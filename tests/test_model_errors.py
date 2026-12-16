"""One exact error test for each message of the base type model (PROMPT §3.1-§3.7)."""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from src.lexer.lexer import Lexer
from src.parser.parser import Parser
from src.semantic.module_resolver import ModuleResolver
from src.semantic.type_checker import InstantiationError, TypeChecker


ROOT = Path(__file__).resolve().parents[1]


def failure(body: str) -> SemanticError:
    """Check `body` as module `app`, its first line being line 2, and return the error."""
    path = str(ROOT / "errors.vl")
    ast = Parser(Lexer("module app {\n" + body + "\n}", path).tokenize(), path).parse()
    with pytest.raises(SemanticError) as caught:
        TypeChecker(ModuleResolver(ROOT)).check(ast)
    return caught.value


# The declarations of the temporary-address cases: lines 2-6.
TEMPORARIES = (
    "class Cell { I16 v; OnAlloc(I16 x) { v = x; } }\n"
    "Cell Make() { ret Init<Cell>(7); }\n"
    "class Pair { Cell c; OnAlloc() { c = Init<Cell>(2); } }\n"
    "Pair MakePair() { ret Init<Pair>(); }\n"
    "Ptr<Cell> g = null;\n"
)

# The declarations of the cases of objects holding a local address: lines 2-6.
HOLDERS = (
    "class Cell { I16 v; OnAlloc(I16 x) { v = x; } }\n"
    "class Holder { Ptr<Cell> p; }\n"
    "class Wrap { Holder h; }\n"
    "class Ctor { Ptr<Cell> p; OnAlloc(Ptr<Cell> q) { p = q; } }\n"
    "Holder g = Init<Holder>();\n"
)

# The declarations of the multi-dispatch cases: lines 2-4.
TAKERS = (
    "I16 freed = 0;\n"
    "class Res { I16 v; OnAlloc(I16 x) { v = x; } OnFree { freed = freed + 1; } }\n"
    "class Taker { U0 Take(Res r) { } }\n"
)

CASES = [
    # §3.1 prelude
    ("primitive Foo;\nI16 main() { ret 0; }",
     "primitive declarations are reserved to stdlib::core::prelude", 2),
    ("I16 F();\nI16 main() { ret 0; }", "function 'F' has no body", 2),
    ("I16 main() { Int a = 1;\nret 0; }", "unknown type 'Int'", 2),
    ("I16 main() { String s = \"x\";\nret 0; }", "unknown type 'String'", 2),
    ("I16 main() { Array<I16> a = Init<Array<I16>>(1);\nret 0; }", "unknown type 'Array'", 2),
    ("I16 main() { Ptr<Storeable> a = null;\nret 0; }", "unknown type 'Storeable'", 2),
    # §3.2 objects by value
    ("type Shape { skeleton I16 Area(); }\nI16 main() { Shape s;\nret 0; }",
     "a type has no size; use Ref<Shape> or Ptr<Shape>", 3),
    ("I16 main() { I16 x = Init<I16>();\nret x; }",
     "Init creates objects of a class; 'I16' is not a class", 2),
    ("class P { P inner; }\nI16 main() { ret 0; }", "class P contains itself; use Ptr<P>", 2),
    ("class Base {}\nclass Derived : Base {}\nI16 main() { Derived d = Init<Derived>();\nBase b = d;\nret 0; }",
     "cannot initialise Base from Derived: objects are copied only between the same class; "
     "use d.Reference() or d.Pointer()", 5),
    ("class Res { OnFree {} }\nI16 main() { Res r = Init<Res>();\nRes s = r;\nret 0; }",
     "cannot copy Res: it has OnFree; share it with r.Reference() or r.Pointer()", 4),
    ("class T { I16 v; }\nI16 main() { T t = Init<T>();\nPtr<T> p = &t;\nret 0; }",
     "cannot take the address of an object with &; use t.Pointer()", 4),
    ("class P { I16 x; }\nI16 main() { P t = Init<P>();\nPtr<P> p = t.Pointer();\nP q = *p;\nret 0; }",
     "cannot dereference a pointer to an object with *; use p.x or p[0]", 5),
    ("class P { I16 x; }\nI16 main() { Ref<P> r;\nret 0; }", "a Ref<P> variable needs an initializer", 3),
    ("class P { I16 x; }\nclass Q { Ref<P> r; }\nI16 main() { ret 0; }",
     "a field cannot have type Ref<P>; use Ptr<P>", 3),
    ("import stdlib::types::array::{Array};\nclass P { I16 x; }\nI16 main() { Array<Ref<P>> a = Init<Array<Ref<P>>>(1);\nret 0; }",
     "Ref<P> cannot be a type argument; use Ptr<P>", 4),
    ("class P { I16 x; U0 Take(Self s) {} }\nI16 main() { ret 0; }",
     "Self can only appear in the return type of a method", 2),
    ("class P { I16 x; }\nI16 F(Self s) { ret 0; }\nI16 main() { ret 0; }",
     "Self can only appear in the return type of a method", 3),
    ("class P { I16 x; }\nI16 main() { P p = Init<P>();\nFree(p);\nret 0; }",
     "Free releases heap memory through a pointer; 'p' is destroyed at the end of its scope", 4),
    ("class P { I16 x; }\nI16 main() { P p = null;\nret 0; }", "cannot initialise P from Ptr<U0>", 3),
    ("class Res { OnFree {} }\nI16 main() { Res r = Init<Res>();\nRes s = Init<Res>();\nr = s;\nret 0; }",
     "cannot copy Res: it has OnFree; share it with s.Reference() or s.Pointer()", 5),
    ("class P { I16 x; }\nI16 main() { Ptr<P> q = Init<P>();\nret 0; }", "cannot initialise Ptr<P> from P", 3),
    ("I16 main() { Ptr<I16> q = Init<Ptr<I16>>();\nret 0; }",
     "Init creates objects of a class; 'Ptr<I16>' is not a class", 2),
    ("class A { Ptr<Self> Me() { ret self; } }\nclass B : A { Ptr<A> Me() { ret null; } }\nI16 main() { ret 0; }",
     "class 'B' method 'Me' must match inherited signature Ptr<Self>()", 3),
    ("class A { [[static]] I16 count = 0; }\nclass B : A { I16 count; }\nI16 main() { ret 0; }",
     "class 'B': 'count' duplicates an inherited member", 3),
    # §3.2 dangling pointers
    ("class P { I16 x; }\nRef<P> F() { P x = Init<P>();\nret x.Reference(); }\nI16 main() { ret 0; }",
     "returns the address of local 'x', which is destroyed when F returns", 4),
    ("class P { I16 x; }\nPtr<P> F() { P p = Init<P>();\nret p.Pointer(); }\nI16 main() { ret 0; }",
     "returns the address of local 'p', which is destroyed when F returns", 4),
    ("class P { I16 x; }\nPtr<P> F() { P p = Init<P>();\nPtr<P> q = p.Pointer();\nret q; }\nI16 main() { ret 0; }",
     "returns the address of local 'p', which is destroyed when F returns", 5),
    ("class P { I16 x; }\nPtr<P> g = null;\nI16 main() { P p = Init<P>();\ng = p.Pointer();\nret 0; }",
     "stores the address of local 'p', which is destroyed when main returns", 5),
    ("class P { I16 x; }\nclass H { Ptr<P> p; }\nI16 main() { P p = Init<P>();\nPtr<H> h = Init<Ptr<H>>();\nh.p = p.Pointer();\nFree(h);\nret 0; }",
     "stores the address of local 'p', which is destroyed when main returns", 6),
    ("class P { I16 x; }\nI16 main() { P p = Init<P>();\nFree(p.Pointer());\nret 0; }",
     "frees the address of local 'p', which is destroyed when main returns", 4),
    # P0.3 addresses of temporaries
    (TEMPORARIES + "Ptr<Cell> F() { ret Init<Cell>(1).Pointer(); }\nI16 main() { ret 0; }",
     "returns the address of a temporary Cell, which is destroyed at the end of the statement", 7),
    (TEMPORARIES + "I16 main() { Ptr<Cell> p = Make().Pointer();\nret 0; }",
     "stores the address of a temporary Cell, which is destroyed at the end of the statement", 7),
    (TEMPORARIES + "I16 main() { Ptr<Cell> p = null;\np = Init<Cell>(3).Pointer();\nret 0; }",
     "stores the address of a temporary Cell, which is destroyed at the end of the statement", 8),
    (TEMPORARIES + "I16 main() { g = Make().Pointer();\nret 0; }",
     "stores the address of a temporary Cell, which is destroyed at the end of the statement", 7),
    (TEMPORARIES + "I16 main() { Free(Make().Pointer());\nret 0; }",
     "frees the address of a temporary Cell, which is destroyed at the end of the statement", 7),
    (TEMPORARIES + "I16 main() { Ptr<Cell> p = MakePair().c.Pointer();\nret 0; }",
     "stores the address of a temporary Pair, which is destroyed at the end of the statement", 7),
    (TEMPORARIES + "I16 main() { Ref<Cell> r = Make().Reference();\nret 0; }",
     "stores the address of a temporary Cell, which is destroyed at the end of the statement", 7),
    # P1.6 the whole path to a temporary
    (TEMPORARIES + "I16 main() { Ptr<Cell> p = MakePair().Pointer().c.Pointer();\nret 0; }",
     "stores the address of a temporary Pair, which is destroyed at the end of the statement", 7),
    (TEMPORARIES + "I16 main() { Ptr<I16> p = &MakePair().c.v;\nret 0; }",
     "address-of requires an addressable expression", 7),
    (TEMPORARIES + "I16 main() { MakePair().c.v = 1;\nret 0; }",
     "cannot assign to a field of a temporary object", 7),
    (TEMPORARIES + "I16 main() { Ptr<I16> p = &MakePair().Pointer().c.v;\nret 0; }",
     "stores the address of a temporary Pair, which is destroyed at the end of the statement", 7),
    # P1.3 objects that hold the address of a local
    (HOLDERS + "Holder F() { Cell x = Init<Cell>(1);\nHolder h = Init<Holder>();\nh.p = x.Pointer();\nret h; }\n"
     "I16 main() { ret 0; }",
     "returns the address of local 'x', which is destroyed when F returns", 10),
    (HOLDERS + "Ctor F() { Cell x = Init<Cell>(1);\nCtor c = Init<Ctor>(x.Pointer());\nret c; }\nI16 main() { ret 0; }",
     "returns the address of local 'x', which is destroyed when F returns", 9),
    (HOLDERS + "Ctor F() { Cell x = Init<Cell>(1);\nret Init<Ctor>(x.Pointer()); }\nI16 main() { ret 0; }",
     "returns the address of local 'x', which is destroyed when F returns", 8),
    (HOLDERS + "I16 main() { Cell x = Init<Cell>(1);\nHolder h = Init<Holder>();\nh.p = x.Pointer();\ng = h;\nret 0; }",
     "stores the address of local 'x', which is destroyed when main returns", 10),
    (HOLDERS + "Wrap F() { Cell x = Init<Cell>(1);\nWrap w = Init<Wrap>();\nw.h.p = x.Pointer();\nret w; }\n"
     "I16 main() { ret 0; }",
     "returns the address of local 'x', which is destroyed when F returns", 10),
    (HOLDERS + "Holder F() { Cell x = Init<Cell>(1);\nHolder h = Init<Holder>();\nh.p = x.Pointer();\nHolder k = h;\n"
     "ret k; }\nI16 main() { ret 0; }",
     "returns the address of local 'x', which is destroyed when F returns", 11),
    (HOLDERS + "Ptr<Cell> F() { Cell x = Init<Cell>(1);\nHolder h = Init<Holder>();\nh.p = x.Pointer();\nret h.p; }\n"
     "I16 main() { ret 0; }",
     "returns the address of local 'x', which is destroyed when F returns", 10),
    (HOLDERS + "Ptr<Cell> F() { Cell x = Init<Cell>(1);\nHolder h = Init<Holder>();\nh.p = x.Pointer();\n"
     "Ptr<Cell> q = h.p;\nret q; }\nI16 main() { ret 0; }",
     "returns the address of local 'x', which is destroyed when F returns", 11),
    # P1.2 a multi-dispatch argument that is not copyable
    (TAKERS + "I16 main() { Taker a = Init<Taker>();\nTaker b = Init<Taker>();\n{a, b}.Take(Init<Res>(1));\nret 0; }",
     "cannot pass a Res object to several targets: Res is not copyable", 7),
    (TAKERS + "I16 main() { Taker a = Init<Taker>();\n{a}.Take(Init<Res>(1));\nret 0; }",
     "cannot pass a Res object to several targets: Res is not copyable", 6),
    # §3.2 static members
    ("class P { I16 x; [[static]] I16 Get() { ret self.x; } }\nI16 main() { ret 0; }",
     "'self' is not available in a static method", 2),
    ("class Counter { I16 value; [[static]] I16 Get() { ret value; } }\nI16 main() { ret 0; }",
     "'self' is not available in a static method", 2),
    ("class Counter { I16 value; }\nI16 main() { ret Counter::value; }",
     "'value' is an instance field of Counter; use an object, as in c.value", 3),
    ("class Counter { I16 value; I16 Next() { ret 1; } }\nI16 main() { ret Counter::Next(); }",
     "'Next' is an instance method of Counter; use an object, as in c.Next()", 3),
    ("class Counter { [[static]] I16 Get() { ret 1; } }\nI16 main() { Counter c = Init<Counter>();\nret c.Get(); }",
     "Get is static; call it as Counter::Get()", 4),
    ("class P { I16 x; [[static]] Ptr<Self> Make() { ret null; } }\nI16 main() { ret 0; }",
     "Self can only appear in the return type of a method", 2),
    ("[[static]] type Shape { skeleton I16 Area(); }\nI16 main() { ret 0; }",
     "tag 'static' is not allowed on type 'Shape'", 2),
    ("class P { [[static]] OnAlloc() {} }\nI16 main() { ret 0; }",
     "tag 'static' is not allowed on OnAlloc of class 'P'", 2),
    ("type Shape { [[static]] skeleton I16 Area(); }\nI16 main() { ret 0; }",
     "tag 'static' is not allowed on skeleton method 'Area'", 2),
    ("[[static]] I16 value = 1;\nI16 main() { ret 0; }", "tag 'static' is not allowed on global 'value'", 2),
    # §3.3 generics
    ("class Holder<T> { T item; I16 Area() { ret item.Area(); } }\nI16 main() { ret 0; }",
     "T has no members; add a bound such as <T : Shape>", 2),
    ("class Holder<T> { U0 Make() { T t = Init<T>(); } }\nI16 main() { ret 0; }",
     "Init needs a concrete class; 'T' is a type parameter", 2),
    ("class Holder<T> { T item; }\nI16 main() { Holder<I16, I16> h = Init<Holder<I16, I16>>();\nret 0; }",
     "Holder expects 1 type argument, got 2", 3),
    ("class P { I16 x; }\nT Pick<T>(B8 f, T a, T b) { ret a; }\nI16 main() { P p = Init<P>();\nI16 n = 1;\nP v = Pick(true, n, p);\nret 0; }",
     "cannot infer type argument T of Pick: got I16 and P", 6),
    ("class Base { I16 x; }\nclass Derived : Base {}\nclass Box<T> { T v; }\n"
     "I16 main() { Ptr<Box<Derived>> d = Init<Ptr<Box<Derived>>>();\nPtr<Box<Base>> b = d;\nret 0; }",
     "cannot initialise Ptr<Box<Base>> from Ptr<Box<Derived>>", 6),
    # §3.4 builtins as functions
    ("class P { I16 x; }\nI16 main() { P p = Init<P>();\nPrint(p);\nret 0; }",
     "Print cannot print a P object; pass a String, for example from a method that returns one", 4),
    ("class P { I16 x; }\nI16 main() { P p = Init<P>();\nASM([[in]] R0 = p;) { MOV R1, R0 }\nret 0; }",
     "cannot bind a P object to register R0", 4),
    ("I16 main() { ret SizeOf(I16); }", "SizeOf takes no arguments; write SizeOf<I16>()", 2),
    ("import stdlib::types::string::{String};\nclass P { I16 x; String Describe() { ret \"p\"; } }\n"
     "I16 main() { P p = Init<P>();\nPrint(p);\nret 0; }",
     "Print cannot print a P object; pass a String, for example from a method that returns one", 5),
    ("U0 F() {}\nI16 main() { Print(F());\nret 0; }", "Print expects a value, got U0", 3),
    ("I16 main() { Free(3);\nret 0; }", "Free expects a pointer, got I16", 2),
    # §3.1 prelude declarations outside the prelude
    ("[[intrinsic]] I16 Twice(I16 v);\nI16 main() { ret 0; }",
     "tag 'intrinsic' is not allowed on function 'Twice'", 2),
    ("I16 main() { I16 x = 1;\nPtr<I16> p = x.Pointer();\nret 0; }",
     "primitive type 'I16' has no methods; use stdlib::types::int::Int", 3),
    # §3.5 one call form
    ("I16 F(I16 a, I16 b) { ret a; }\nI16 main() { ret F(1, a: 2); }", "parameter 'a' of F is given more than once", 3),
    ("I16 F(I16 a, I16 b) { ret a; }\nI16 main() { ret F(1, c: 2); }", "F has no parameter named 'c'", 3),
    ("I16 F(I16 a, I16 b) { ret a; }\nI16 main() { ret F(a: 1, 2); }", "positional argument after a named argument", 3),
    ("class Point { I16 x; I16 y; OnAlloc(I16 x0, I16 y0) {} }\nI16 main() { Point p = Init<Point>(3);\nret 0; }",
     "Init<Point> expects 2 arguments, got 1 (missing 'y0')", 3),
    # §3.6 B8
    ("I16 main() { I16 x = 1;\nif (x) { ret 1; }\nret 0; }", "condition must be B8, got I16", 3),
    ("I16 main() { I16 x = 1;\nB8 b = Cast<B8>(x);\nret 0; }", "cannot cast I16 to B8", 3),
    ("import stdlib::types::int::{Int};\nI16 main() { Int a = 1;\nI16 b = 1;\nif (a == b) { ret 1; }\nret 0; }",
     "cannot compare Int objects with ==; use Equals, or a.Pointer() == b.Pointer() for identity", 5),
    ("class Pt { I16 x; }\nI16 main() { Pt a = Init<Pt>();\nPt b = Init<Pt>();\nif (a == b) { ret 1; }\nret 0; }",
     "cannot compare Pt objects with ==; use Equals, or a.Pointer() == b.Pointer() for identity", 5),
    ("I16 main() {\nNULL p = null;\nret 0; }", "unknown type 'NULL'", 3),
]


@pytest.mark.parametrize(("body", "message", "line"), CASES, ids=[case[1][:60] for case in CASES])
def test_model_error_message_and_line(body, message, line):
    error = failure(body)
    assert error.message == message
    assert error.location is not None and error.location.line == line


@pytest.mark.parametrize(("body", "hint"), [
    ("I16 main() { Int a = 1;\nret 0; }", "import stdlib::types::int::{Int};"),
    ("I16 main() { Ptr<Storeable> a = null;\nret 0; }", "import stdlib::core::storeable::{Storeable};"),
    ("I16 main() { Bool a = true;\nret 0; }", "import stdlib::types::bool::{Bool};"),
    ("I16 main() { String s = \"x\";\nret 0; }", "import stdlib::types::string::{String};"),
    ("I16 main() { Array<I16> a = Init<Array<I16>>(1);\nret 0; }", "import stdlib::types::array::{Array};"),
    ("I16 main() { I16 x = 1;\nPtr<I16> p = x.Pointer();\nret 0; }", "take its address with &x"),
    ("I16 main() { I16 x = 1;\nB8 b = Cast<B8>(x);\nret 0; }", "compare instead: x != 0"),
    ("I16 main() { I16 x = 1;\nif (x) { ret 1; }\nret 0; }", "compare the value, as in x != 0"),
    (TAKERS + "I16 main() { Taker a = Init<Taker>();\n{a}.Take(Init<Res>(1));\nret 0; }",
     "pass a Ref<Res> or a Ptr<Res>, or call each target separately"),
    (HOLDERS + "Holder F() { Cell x = Init<Cell>(1);\nHolder h = Init<Holder>();\nh.p = x.Pointer();\nret h; }\n"
     "I16 main() { ret 0; }",
     "keep objects that must outlive the call on the heap, as with Init<Ptr<T>>(...)"),
    ("class P { I16 x; }\nT Pick<T>(B8 f, T a, T b) { ret a; }\nI16 main() { P p = Init<P>();\nI16 n = 1;\nP v = Pick(true, n, p);\nret 0; }",
     "write the type arguments, as in Pick<I16>(...)"),
])
def test_model_error_hint(body, hint):
    assert failure(body).diagnostic.hint == hint


@pytest.mark.parametrize(("body", "message", "line"), [
    ("type Shape { skeleton I16 Area(); }\nclass Holder<T : Shape> { T item; }\nI16 main() { Holder<I16> h = Init<Holder<I16>>();\nret 0; }",
     "'I16' does not satisfy the bound Shape of T in Holder", 4),
    ("import stdlib::types::array::{Array};\nclass Res { OnFree {} }\nI16 main() { Array<Res> a = Init<Array<Res>>(1);\nret 0; }",
     "Array<Res> cannot be instantiated: Array.Get copies a T and Res is not copyable; use Array<Ptr<Res>>", 4),
    ("class Box<T> { T v;\nRef<T> Get() { ret Cast<Ref<T>>(Cast<I16>(self)); } }\nI16 main() { Box<I16> b;\nret 0; }",
     "Box<I16> cannot be instantiated: 'I16' does not satisfy the bound Storeable of T in Ref", 4),
    # A generic method forwards an object of its type argument to several targets.
    ("class Res { OnFree {} }\nclass Box<T> { T item; }\nclass Taker<T> { U0 Take(Box<T> r) { } }\n"
     "class Fwd<T> { Taker<T> a;\nTaker<T> b;\nU0 Send() { {a, b}.Take(Init<Box<T>>()); } }\n"
     "I16 main() { Fwd<Res> f = Init<Fwd<Res>>();\nf.Send();\nret 0; }",
     "Fwd<Res> cannot be instantiated: cannot pass a Box<Res> object to several targets: Box<Res> is not copyable", 8),
])
def test_instantiation_error_names_the_instance_at_its_use(body, message, line):
    error = failure(body)
    assert isinstance(error, InstantiationError)
    assert error.message == message
    assert error.location is not None and error.location.line == line


def test_instantiation_depth_reports_the_chain():
    error = failure("class Node<T> { Ptr<Node<Ptr<T>>> next; }\nI16 main() { Node<I16> n = Init<Node<I16>>();\nret 0; }")
    assert isinstance(error, InstantiationError)
    head = "generic instantiation nested more than 32 levels: Node<I16> -> Node<Ptr<I16>> -> "
    assert error.message.startswith(head)
    assert error.message.count(" -> ") == 32
    assert error.location is not None and error.location.line == 3


def vendored_stdlib(tmp_path: Path, prelude_edit) -> Path:
    import shutil

    shutil.copytree(ROOT / "stdlib", tmp_path / "stdlib")
    prelude = tmp_path / "stdlib" / "core" / "prelude.vl"
    prelude.write_text(prelude_edit(prelude.read_text(encoding="utf-8")), encoding="utf-8")
    return tmp_path


def prelude_failure(root: Path) -> SemanticError:
    path = str(root / "app.vl")
    ast = Parser(Lexer("module app {\nI16 main() { ret 0; }\n}", path).tokenize(), path).parse()
    with pytest.raises(SemanticError) as caught:
        TypeChecker(ModuleResolver(root, stdlib_root=root)).check(ast)
    return caught.value


def _line_of(text: str, needle: str) -> int:
    return text[:text.index(needle)].count("\n") + 1


@pytest.mark.parametrize(("edit", "message", "needle"), [
    (lambda text: text.replace("[[visible]] primitive B8;", ""),
     "stdlib::core::prelude must declare the primitive 'B8'", "module prelude"),
    (lambda text: text.replace("[[visible]] primitive B8;", "[[visible]] primitive B8;\n[[visible]] primitive B9;"),
     "unknown primitive 'B9'", "primitive B9;"),
    (lambda text: text.replace("[[visible]] primitive B8;", "[[visible]] primitive B8;\n[[intrinsic, visible]] I16 Twice(I16 v);"),
     "unknown intrinsic 'Twice'", "I16 Twice("),
])
def test_prelude_declarations_are_checked_on_their_line(tmp_path, edit, message, needle):
    root = vendored_stdlib(tmp_path, edit)
    error = prelude_failure(root)
    assert error.message == message
    text = (root / "stdlib" / "core" / "prelude.vl").read_text(encoding="utf-8")
    assert error.location is not None and error.location.line == _line_of(text, needle)


def test_a_declaration_shadows_a_prelude_name_and_the_path_still_reaches_it():
    from tests.codegen_helpers import compile_with_symbols
    from tests.cpu_helpers import run_program

    error = failure("class Print {}\nI16 main() { Print(1);\nret 0; }")
    assert error.message == "'Print' is a class, not a function"
    assembly = compile_with_symbols(
        "module app {\nclass Print {}\nI16 main() { stdlib::core::prelude::Print(5);\nret 7; }\n}",
        str(ROOT / "shadow.vl"), project_root=ROOT,
    )
    assert run_program(assembly)["registers"]["R0"]["dec"] == 7


def test_a_class_shadows_a_primitive_and_the_path_still_reaches_it():
    from tests.codegen_helpers import compile_with_symbols
    from tests.cpu_helpers import run_program

    assembly = compile_with_symbols("""
module app {
    class I16 {
        U8 low;
        OnAlloc(U8 v) { low = v; }
    }

    stdlib::core::prelude::I16 main() {
        I16 boxed = Init<I16>(4);
        stdlib::core::prelude::I16 plain = 3;
        ret plain * 10 + Cast<stdlib::core::prelude::I16>(boxed.low);
    }
}
""", str(ROOT / "shadow.vl"), project_root=ROOT)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 34
