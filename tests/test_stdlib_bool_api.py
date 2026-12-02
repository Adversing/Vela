from __future__ import annotations

import re
from pathlib import Path

from src.lexer.lexer import Lexer
from src.main import compile_source
from src.parser.ast_nodes import (
    CallExpr,
    ClassDecl,
    Expr,
    FreeStmt,
    FunctionDecl,
    IdentifierExpr,
    IfStmt,
    InitExpr,
    IntLiteral,
    MethodCallExpr,
    NamedType,
    ReturnStmt,
    VarDecl,
    WhileStmt,
    ForStmt,
)
from src.parser.parser import Parser
from tests.cpu_helpers import assemble_programs, run_program


ROOT = Path(__file__).resolve().parents[1]

SCALAR_METHODS = {
    "stdlib/types/bool.vl": (
        "Not", "IsTrue", "IsFalse", "Normalize", "And", "Or", "Xor",
        "Nand", "Nor", "Implies", "Equals",
    ),
    "stdlib/types/int.vl": (
        "IsPositive", "IsNegative", "IsZero", "IsEven", "IsOdd",
        "Equals", "LessThan", "GreaterThan", "Between",
    ),
    "stdlib/types/float.vl": (
        "IsPositive", "IsNegative", "IsZero", "Equals", "GreaterThan",
        "LessThan", "GreaterOrEqual", "LessOrEqual",
    ),
    "stdlib/types/char.vl": (
        "IsAlpha", "IsDigit", "IsAlnum", "IsHexDigit", "IsUpper",
        "IsLower", "IsSpace", "IsWhitespace", "IsAscii", "IsControl",
        "IsPrintable", "Equals",
    ),
}

AGGREGATE_METHODS = {
    "stdlib/types/array.vl": (
        "TryPush", "TryPop", "IsEmpty", "IsFull", "Contains", "Insert",
        "RemoveAt",
    ),
    "stdlib/types/matrix.vl": ("IsSquare",),
    "stdlib/types/string.vl": (
        "IsEmpty", "Equals", "StartsWith", "EndsWith", "Contains",
    ),
}

MATH_FUNCTIONS = {
    "stdlib/math.vl": ("IsEven", "IsOdd", "InRange"),
}

TARGETS = {**SCALAR_METHODS, **AGGREGATE_METHODS, **MATH_FUNCTIONS}
BOOL_OPERAND_METHODS = ("And", "Or", "Xor", "Nand", "Nor", "Implies", "Equals")
TARGET_METHOD_NAMES = {
    name for relative_path, names in TARGETS.items()
    if relative_path != "stdlib/math.vl" for name in names
}
TARGET_FUNCTION_NAMES = set(MATH_FUNCTIONS["stdlib/math.vl"])


def _type_name(type_expr) -> str:
    assert isinstance(type_expr, NamedType)
    return type_expr.name


def _parse(relative_path: str):
    path = ROOT / relative_path
    source = path.read_text(encoding="utf-8")
    program = Parser(Lexer(source, str(path)).tokenize(), str(path)).parse()
    assert len(program.modules) == 1
    return source, program.modules[0]


def _functions(relative_path: str) -> dict[str, FunctionDecl]:
    _, module = _parse(relative_path)
    result: dict[str, FunctionDecl] = {}
    for declaration in module.body:
        if isinstance(declaration, FunctionDecl):
            result[declaration.name] = declaration
        elif isinstance(declaration, ClassDecl):
            result.update({method.name: method for method in declaration.methods})
    return result


def _target_functions(mapping: dict[str, tuple[str, ...]]):
    for relative_path, names in mapping.items():
        available = _functions(relative_path)
        for name in names:
            assert name in available, f"{relative_path}: missing {name}"
            yield relative_path, name, available[name]


def _return_statements(statements):
    for statement in statements:
        if isinstance(statement, ReturnStmt):
            yield statement
        elif isinstance(statement, IfStmt):
            yield from _return_statements(statement.then_body)
            yield from _return_statements(statement.else_body)
        elif isinstance(statement, (WhileStmt, ForStmt)):
            yield from _return_statements(statement.body)


def _assert_bool_return_surface(mapping: dict[str, tuple[str, ...]]) -> None:
    for relative_path, name, function in _target_functions(mapping):
        assert _type_name(function.return_type) == "Bool", f"{relative_path}: {name}"
        returns = list(_return_statements(function.body))
        assert returns, f"{relative_path}: {name} has no return"
        for statement in returns:
            value = statement.value
            assert isinstance(value, IdentifierExpr), f"{relative_path}: {name} must return a static Bool reference"
            assert value.name in {"true", "false"}


def _has_bool_import(relative_path: str) -> bool:
    _, module = _parse(relative_path)
    return any(
        item.path == ["stdlib", "types", "bool"]
        for declaration in module.imports
        for item in declaration.items
    )


def _compile(source: str, name: str) -> str:
    return compile_source(source, str(ROOT / f".{name}.vl"), project_root=ROOT)


def _assert_static_bool_consumer_output(asm: str) -> None:
    """Check executable structure without requiring an uninlined symbol."""
    assert re.search(r"^main:\s*$", asm, re.MULTILINE)
    last_line = next(line.strip() for line in reversed(asm.splitlines()) if line.strip())
    assert last_line.endswith(":"), asm
    halt_target = last_line[:-1]
    assert re.search(rf"^\s*B\s+{re.escape(halt_target)}\s*$", asm, re.MULTILINE)
    assert not re.search(r"^\s*MOV\s+PC\s*,\s*R12\s*$", asm, re.MULTILINE)


def _preceding_docblock(source: str, function: FunctionDecl) -> str:
    assert function.location is not None
    lines = source.splitlines(keepends=True)
    declaration_offset = sum(len(line) for line in lines[: function.location.line - 1])
    prefix = source[:declaration_offset]
    matches = list(re.finditer(r"/\*@docs(?P<body>[\s\S]*?)\*/", prefix))
    assert matches
    match = matches[-1]
    assert not prefix[match.end():].strip()
    return match.group("body")


def test_preceding_docblock_selects_only_adjacent_block():
    source = """
    /*@docs module sentinel */
    module docs_fixture {
        /*@docs adjacent function documentation */
        I16 Value() { ret 1; }
    }
    """
    program = Parser(Lexer(source, "docblock-fixture.vl").tokenize(), "docblock-fixture.vl").parse()
    function = next(
        declaration
        for declaration in program.modules[0].body
        if isinstance(declaration, FunctionDecl)
    )

    documentation = _preceding_docblock(source, function)

    assert "adjacent function documentation" in documentation
    assert "module sentinel" not in documentation


def test_scalar_inventory():
    _assert_bool_return_surface(SCALAR_METHODS)
    for relative_path in SCALAR_METHODS:
        if relative_path != "stdlib/types/bool.vl":
            assert _has_bool_import(relative_path)


def test_bool_operand_contract():
    functions = _functions("stdlib/types/bool.vl")
    for name in BOOL_OPERAND_METHODS:
        method = functions[name]
        assert len(method.params) == 1
        assert method.params[0].name == "other"
        assert _type_name(method.params[0].type_expr) == "Bool"

    _, module = _parse("stdlib/types/bool.vl")
    bool_class = next(item for item in module.body if isinstance(item, ClassDecl) and item.name == "Bool")
    value_field = next(field for field in bool_class.fields if field.name == "value")
    assert _type_name(value_field.type_expr) == "I8"
    assert bool_class.on_alloc is not None
    assert [_type_name(param.type_expr) for param in bool_class.on_alloc.params] == ["I8"]
    assert _type_name(functions["ToInt"].return_type) == "I16"

    _compile(
        """
        module bool_contract {
            import stdlib::types::{bool};
            I16 main() {
                Bool left = true;
                Bool right = false;
                Bool combined = left.And(right);
                I16 value = combined.ToInt() + Cast<I16>(left.GetValue());
                Free(combined);
                Free(right);
                Free(left);
                ret value;
            }
        }
        """,
        "bool-operand-contract",
    )


def test_scalar_compile():
    asm = _compile(
        """
        module scalar_bool_api {
            import stdlib::types::{int, float, char, bool};
            I16 main() {
                Int number = -7;
                Float decimal = 2.5;
                Char letter = 'F';
                Bool zero = number.IsZero();
                Bool positive = decimal.IsPositive();
                Bool digit = letter.IsHexDigit();
                Bool either = zero.Or(digit);
                I16 result = zero.ToInt() + positive.ToInt() + digit.ToInt() + either.ToInt();
                Free(either);
                Free(digit);
                Free(positive);
                Free(zero);
                Free(letter);
                Free(decimal);
                Free(number);
                ret result;
            }
        }
        """,
        "scalar-bool-api",
    )
    _assert_static_bool_consumer_output(asm)


def test_aggregate_inventory():
    _assert_bool_return_surface(AGGREGATE_METHODS)
    assert all(_has_bool_import(path) for path in AGGREGATE_METHODS)


def test_aggregate_compile():
    asm = _compile(
        """
        module aggregate_bool_api {
            import stdlib::types::{array, matrix, string, bool};
            I16 main() {
                Array values = Init<Array>(cap: 2);
                Bool pushed = values.TryPush(7);
                Bool present = values.Contains(7);
                Matrix square = Init<Matrix>(r: 1, c: 1);
                Bool isSquare = square.IsSquare();
                Ptr<U8> bytes = "ok";
                String text = Init<String>(p: bytes, length: 2);
                Bool starts = text.StartsWith(bytes, 1);
                I16 result = pushed.ToInt() + present.ToInt() + isSquare.ToInt() + starts.ToInt();
                Free(starts);
                Free(text);
                Free(isSquare);
                Free(square);
                Free(present);
                Free(pushed);
                Free(values);
                ret result;
            }
        }
        """,
        "aggregate-bool-api",
    )
    _assert_static_bool_consumer_output(asm)


def test_math_inventory():
    _assert_bool_return_surface(MATH_FUNCTIONS)
    assert _has_bool_import("stdlib/math.vl")


def test_math_compile():
    asm = _compile(
        """
        module math_bool_api {
            import stdlib::math::*;
            import stdlib::types::{bool};
            I16 main() {
                Bool even = IsEven(-4);
                Bool odd = IsOdd(-3);
                Bool inside = InRange(5, 1, 9);
                I16 result = even.ToInt() + odd.ToInt() + inside.ToInt();
                Free(inside);
                Free(odd);
                Free(even);
                ret result;
            }
        }
        """,
        "math-bool-api",
    )
    _assert_static_bool_consumer_output(asm)


def test_transitive_import_compile():
    # Loading math must resolve its own Bool dependency even when the consumer
    # only calls a non-predicate and does not import Bool into its own scope.
    _compile(
        """
        module transitive_math_import {
            import stdlib::math::*;
            I16 main() {
                Free(IsEven(4));
                ret Abs(-9);
            }
        }
        """,
        "transitive-math-import",
    )


def test_import_order_compile():
    sources = (
        """
        module math_then_bool {
            import stdlib::math::*;
            import stdlib::types::{bool};
            I16 main() {
                Bool result = IsEven(4);
                I16 value = result.ToInt();
                Free(result);
                ret value;
            }
        }
        """,
        """
        module bool_then_math {
            import stdlib::types::{bool};
            import stdlib::math::*;
            I16 main() {
                Bool result = IsEven(4);
                I16 value = result.ToInt();
                Free(result);
                ret value;
            }
        }
        """,
    )
    for index, source in enumerate(sources):
        _compile(source, f"math-import-order-{index}")


def test_repository_consumer_inventory():
    language = (ROOT / "docs/language.md").read_text(encoding="utf-8")
    example = (ROOT / "examples/boxed_values.vl").read_text(encoding="utf-8")
    extended = (ROOT / "tests/test_stdlib_extended.py").read_text(encoding="utf-8")
    frontend = (ROOT / "external/vela-lsp/src/test/frontend.test.ts").read_text(encoding="utf-8")

    assert "Many standard library predicates return `I8`" not in language
    assert ".IsZero() != 0" not in language
    assert "I8 is_z = zero.IsZero()" not in example
    assert "I8 inv = flag.Not()" not in example
    assert not re.search(r"Cast<I16>\([^\n]*(?:IsEven|IsOdd|InRange|IsTrue|IsFalse|Normalize|StartsWith|EndsWith)\(", extended)
    assert not re.search(r"\.\s*(?:Nand|Nor|Implies)\s*\(\s*[01]\s*\)", extended)
    assert not re.search(r"^\s*a\.(?:TryPush|TryPop|Insert|RemoveAt)\([^\n;]*\);", extended, re.MULTILINE)
    for name in sorted({name for names in TARGETS.values() for name in names}):
        assert not re.search(
            rf'\{{\s*name:\s*"{re.escape(name)}",\s*returns:\s*"I8"',
            frontend,
        ), f"stale LSP signature for {name}"
    for name in BOOL_OPERAND_METHODS:
        assert not re.search(
            rf'name:\s*"{name}"[\s\S]{{0,100}}params:\s*\["I8 other"\]',
            frontend,
        ), f"stale Bool operand for {name}"


def _consumer_sources():
    yield "examples/boxed_values.vl", (ROOT / "examples/boxed_values.vl").read_text(encoding="utf-8")
    extended = (ROOT / "tests/test_stdlib_extended.py").read_text(encoding="utf-8")
    for index, match in enumerate(re.finditer(r'compile_project\(\s*"""([\s\S]*?)"""\s*\)', extended), start=1):
        yield f"test_stdlib_extended[{index}]", match.group(1)


def _walk_expr(expr: Expr | None):
    if expr is None:
        return
    yield expr
    for value in vars(expr).values():
        if isinstance(value, Expr):
            yield from _walk_expr(value)
        elif isinstance(value, list):
            for item in value:
                if isinstance(item, Expr):
                    yield from _walk_expr(item)


def _is_target_call(expr: Expr) -> bool:
    if isinstance(expr, MethodCallExpr):
        return expr.method in TARGET_METHOD_NAMES
    if isinstance(expr, CallExpr) and isinstance(expr.callee, IdentifierExpr):
        return expr.callee.name in TARGET_FUNCTION_NAMES
    return False


def test_ownership_consumers():
    # Shared predicate values need no explicit binding or Free. Compile every
    # real consumer so both direct uses and legacy safe Free calls stay valid.
    for label, source in _consumer_sources():
        assert "main:" in _compile(source, label)


def test_documentation_contract():
    for relative_path, name, function in _target_functions(TARGETS):
        source = (ROOT / relative_path).read_text(encoding="utf-8")
        documentation = _preceding_docblock(source, function)
        assert "`Bool`" in documentation, f"{relative_path}: {name} must name Bool"
        assert "shared static" in documentation.casefold(), f"{relative_path}: {name} must state shared storage"
        assert "no allocation or `Free`" in documentation, f"{relative_path}: {name} must state no release obligation"
    source = (ROOT / "stdlib/types/bool.vl").read_text(encoding="utf-8")
    for name in BOOL_OPERAND_METHODS:
        documentation = _preceding_docblock(source, _functions("stdlib/types/bool.vl")[name])
        assert "borrow" in documentation.casefold(), f"Bool.{name}: operand ownership is undocumented"


def test_complete_public_api():
    _assert_bool_return_surface(TARGETS)
    bool_returns: list[str] = []
    i8_returns: list[str] = []
    for path in sorted((ROOT / "stdlib").rglob("*.vl")):
        relative_path = path.relative_to(ROOT).as_posix()
        for name, function in _functions(relative_path).items():
            return_name = function.return_type.name if isinstance(function.return_type, NamedType) else None
            if return_name == "Bool":
                bool_returns.append(f"{relative_path}:{name}")
            elif return_name == "I8":
                i8_returns.append(f"{relative_path}:{name}")
    assert len(bool_returns) == 56, bool_returns
    assert not i8_returns, f"raw public I8 returns remain: {i8_returns}"


BOOL_END_TO_END_SOURCE = """
        module bool_e2e {
            import stdlib::math::*;
            import stdlib::types::{int, array, string, bool};
            I16 main() {
                Int number = 8;
                Bool scalar = number.IsEven();
                Array values = Init<Array>(cap: 1);
                Bool status = values.TryPush(8);
                Ptr<U8> bytes = "v";
                String text = Init<String>(p: bytes, length: 1);
                Bool textOk = text.Contains('v');
                Bool mathOk = InRange(8, 0, 10);
                Bool both = scalar.And(mathOk);
                I16 result = status.ToInt() + textOk.ToInt() + both.ToInt();
                Free(both);
                Free(mathOk);
                Free(textOk);
                Free(text);
                Free(status);
                Free(values);
                Free(scalar);
                Free(number);
                ret result;
            }
        }
        """


def test_end_to_end() -> None:
    asm = _compile(BOOL_END_TO_END_SOURCE, "bool-e2e")
    image, symbols = assemble_programs(asm)[0]
    assert image and "main" in symbols
    assert 0 < symbols["main"] < len(image)
    snapshot = run_program(asm)
    assert snapshot["registers"]["R0"]["dec"] == 3, snapshot
