"""Standard-library predicates return the primitive `B8`; `Bool` is the box class of `B8` (§3.6)."""
from __future__ import annotations

import re
from pathlib import Path

import pytest

from src.lexer.lexer import Lexer
from src.main import compile_source
from src.parser.ast_nodes import ClassDecl, FunctionDecl, NamedType
from src.parser.parser import Parser
from tests.cpu_helpers import assemble_programs, run_program


ROOT = Path(__file__).resolve().parents[1]

SCALAR_METHODS = {
    "stdlib/types/bool.vl": (
        "Not", "IsTrue", "IsFalse", "And", "Or", "Xor",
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


def _assert_b8_return_surface(mapping: dict[str, tuple[str, ...]]) -> None:
    for relative_path, name, function in _target_functions(mapping):
        assert _type_name(function.return_type) == "B8", f"{relative_path}: {name}"


def _has_bool_import(relative_path: str) -> bool:
    _, module = _parse(relative_path)
    return any(
        item.path == ["stdlib", "types", "bool"]
        for declaration in module.imports
        for item in declaration.items
    )


def _run(source: str, name: str) -> int:
    asm = compile_source(source, str(ROOT / f".{name}.vl"), project_root=ROOT)
    return run_program(asm)["registers"]["R0"]["dec"]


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
    _assert_b8_return_surface(SCALAR_METHODS)
    # B8 needs no import: no predicate module depends on Bool.
    for relative_path in SCALAR_METHODS:
        if relative_path != "stdlib/types/bool.vl":
            assert not _has_bool_import(relative_path), relative_path
    assert "Normalize" not in _functions("stdlib/types/bool.vl")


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
    assert _type_name(value_field.type_expr) == "B8"
    assert bool_class.on_alloc is not None
    assert [_type_name(param.type_expr) for param in bool_class.on_alloc.params] == ["B8"]
    assert _type_name(functions["ToInt"].return_type) == "I16"

    # A B8 operand converts to the Bool parameter; the B8 result needs no Free.
    assert _run(
        """
        module bool_contract {
            import stdlib::types::bool::{Bool};
            I16 main() {
                Bool left = true;
                Bool right = false;
                B8 combined = left.And(right);
                B8 either = left.Or(1 < 2);
                ret Cast<I16>(combined) * 100 + Cast<I16>(either) * 10 + Cast<I16>(left.GetValue());
            }
        }
        """,
        "bool-operand-contract",
    ) == 11


def test_scalar_predicates_execute_without_importing_bool():
    assert _run(
        """
        module scalar_bool_api {
            import stdlib::types::int::{Int};
            import stdlib::types::float::{Float};
            import stdlib::types::char::{Char};
            I16 main() {
                Int number = -7;
                Float decimal = 2.5;
                Char letter = 'F';
                B8 zero = number.IsZero();
                B8 positive = decimal.IsPositive();
                B8 digit = letter.IsHexDigit();
                B8 either = zero || digit;
                ret Cast<I16>(zero) + Cast<I16>(positive) * 10 + Cast<I16>(digit) * 100 + Cast<I16>(either) * 1000;
            }
        }
        """,
        "scalar-bool-api",
    ) == 1110


def test_aggregate_inventory():
    _assert_b8_return_surface(AGGREGATE_METHODS)
    assert not any(_has_bool_import(path) for path in AGGREGATE_METHODS)


def test_aggregate_predicates_execute():
    assert _run(
        """
        module aggregate_bool_api {
            import stdlib::types::array::{Array};
            import stdlib::types::matrix::{Matrix};
            import stdlib::types::string::{String};
            I16 main() {
                Array<I16> values = Init<Array<I16>>(2);
                B8 pushed = values.TryPush(7);
                B8 present = values.Contains(7);
                Matrix square = Init<Matrix>(1, 1);
                B8 isSquare = square.IsSquare();
                String text = "ok";
                B8 starts = text.StartsWith("o");
                ret Cast<I16>(pushed) + Cast<I16>(present) * 10 + Cast<I16>(isSquare) * 100 + Cast<I16>(starts) * 1000;
            }
        }
        """,
        "aggregate-bool-api",
    ) == 1111


def test_math_inventory():
    _assert_b8_return_surface(MATH_FUNCTIONS)
    assert not _has_bool_import("stdlib/math.vl")


def test_math_predicates_execute():
    assert _run(
        """
        module math_bool_api {
            import stdlib::math::{IsEven, IsOdd, InRange};
            I16 main() {
                B8 even = IsEven(-4);
                B8 odd = IsOdd(-3);
                B8 inside = InRange(5, 1, 9);
                B8 outside = InRange(10, 1, 9);
                ret Cast<I16>(even) + Cast<I16>(odd) * 10 + Cast<I16>(inside) * 100 + Cast<I16>(outside) * 1000;
            }
        }
        """,
        "math-bool-api",
    ) == 111


@pytest.mark.parametrize("imports", [
    "import stdlib::math::{IsEven, Abs}; import stdlib::types::bool::{Bool};",
    "import stdlib::types::bool::{Bool}; import stdlib::math::{IsEven, Abs};",
])
def test_predicate_result_boxes_in_either_import_order(imports):
    assert _run(
        "module order { " + imports + """
            I16 main() {
                Bool result = IsEven(4);
                ret result.ToInt() + Abs(-9);
            }
        }
        """,
        "math-import-order",
    ) == 10


def test_predicate_used_directly_as_a_condition():
    # A B8 result is a condition as it is: no Bool, no import, no Free.
    assert _run(
        """
        module direct {
            import stdlib::math::{IsEven, Abs};
            I16 main() {
                if (IsEven(4) && !IsEven(3)) { ret Abs(-9); }
                ret 0;
            }
        }
        """,
        "transitive-math-import",
    ) == 9


def test_repository_consumer_inventory():
    language = (ROOT / "docs/language.md").read_text(encoding="utf-8")
    example = (ROOT / "examples/boxed_values.vl").read_text(encoding="utf-8")
    frontend = (ROOT / "external/vela-lsp/src/test/frontend.test.ts").read_text(encoding="utf-8")

    assert "canonical `Bool`" not in language
    assert "Normalize()" not in language
    assert "Bool inv = flag.Not()" not in example
    for name in sorted({name for names in TARGETS.values() for name in names}):
        for match in re.finditer(rf'name:\s*"{re.escape(name)}",\s*returns:\s*"(\w+)"', frontend):
            assert match.group(1) == "B8", f"stale LSP signature for {name}: {match.group(1)}"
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


def test_predicate_consumers_compile():
    sources = list(_consumer_sources())
    assert len(sources) >= 2
    for label, source in sources:
        assert "main:" in compile_source(source, str(ROOT / f".{label}.vl"), project_root=ROOT), label


def test_documentation_contract():
    for relative_path, name, function in _target_functions(TARGETS):
        source = (ROOT / relative_path).read_text(encoding="utf-8")
        documentation = _preceding_docblock(source, function)
        assert "`true`" in documentation or "`B8`" in documentation, f"{relative_path}: {name} must name its B8 result"
        assert "shared static" not in documentation.casefold(), f"{relative_path}: {name}"
    source = (ROOT / "stdlib/types/bool.vl").read_text(encoding="utf-8")
    functions = _functions("stdlib/types/bool.vl")
    for name in BOOL_OPERAND_METHODS:
        documentation = _preceding_docblock(source, functions[name])
        assert "a copy" in documentation, f"Bool.{name}: operand passing is undocumented"


def test_complete_public_api():
    _assert_b8_return_surface(TARGETS)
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
    assert not bool_returns, f"predicates must return B8: {bool_returns}"
    assert not i8_returns, f"raw public I8 returns remain: {i8_returns}"


BOOL_END_TO_END_SOURCE = """
        module bool_e2e {
            import stdlib::math::{InRange};
            import stdlib::types::int::{Int};
            import stdlib::types::array::{Array};
            import stdlib::types::string::{String};
            import stdlib::types::bool::{Bool};
            I16 main() {
                Int number = 8;
                Bool scalar = number.IsEven();
                Array<I16> values = Init<Array<I16>>(1);
                B8 status = values.TryPush(8);
                String text = "v";
                B8 textOk = text.Contains('v');
                B8 both = scalar.And(InRange(8, 0, 10));
                ret Cast<I16>(status) + Cast<I16>(textOk) + Cast<I16>(both);
            }
        }
        """


def test_end_to_end() -> None:
    asm = compile_source(BOOL_END_TO_END_SOURCE, str(ROOT / ".bool-e2e.vl"), project_root=ROOT)
    image, symbols = assemble_programs(asm)[0]
    assert image and "main" in symbols
    assert 0 < symbols["main"] < len(image)
    snapshot = run_program(asm)
    assert snapshot["registers"]["R0"]["dec"] == 3, snapshot
