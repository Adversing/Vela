from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

import pytest

from src.lexer.lexer import Lexer
from src.main import compile_source
from src.parser.ast_nodes import AliasDecl, ClassDecl, FunctionDecl, PrimitiveDecl, TypeDecl, VarDecl
from src.parser.parser import Parser


ROOT = Path(__file__).resolve().parents[1]

GROUPS = {
    "collections": ("stdlib/types/array.vl", "stdlib/types/matrix.vl"),
    "text": ("stdlib/types/string.vl", "stdlib/types/char.vl"),
    "scalars": (
        "stdlib/types/int.vl",
        "stdlib/types/float.vl",
        "stdlib/types/bool.vl",
    ),
    "core_math": ("stdlib/core/prelude.vl", "stdlib/core/storeable.vl", "stdlib/math.vl"),
}

EXPECTED_DECLARATIONS = {
    "stdlib/core/prelude.vl": (
        "module:prelude", "primitive:U0", "primitive:U8", "primitive:I8",
        "primitive:U16", "primitive:I16", "primitive:F16", "primitive:B8",
        "primitive:Ptr", "primitive:Ref", "function:Init", "function:Cast",
        "function:SizeOf", "function:Free", "function:Print", "function:Malloc",
    ),
    "stdlib/core/storeable.vl": (
        "module:storeable", "class:Storeable", "method:Storeable.OnAlloc",
        "method:Storeable.GetSize", "method:Storeable.Pointer",
        "method:Storeable.Reference",
    ),
    "stdlib/math.vl": (
        "module:math", "function:Abs", "function:Min", "function:Max",
        "function:Square", "function:Cube", "function:IsEven",
        "function:IsOdd", "function:AbsDiff", "function:InRange",
        "function:Clamp", "function:Pow", "function:Gcd", "function:Sign",
    ),
    "stdlib/types/array.vl": (
        "module:array", "class:Array", "field:Array.data", "field:Array.length",
        "field:Array.capacity", "method:Array.OnAlloc", "method:Array.OnFree",
        "method:Array.Get", "method:Array.At", "method:Array.Capacity", "method:Array.Remaining",
        "method:Array.Set", "method:Array.Push", "method:Array.TryPush",
        "method:Array.Pop", "method:Array.TryPop", "method:Array.IsEmpty",
        "method:Array.IsFull", "method:Array.First", "method:Array.Last",
        "method:Array.Contains", "method:Array.Count", "method:Array.IndexOf",
        "method:Array.LastIndexOf", "method:Array.Fill", "method:Array.Clear",
        "method:Array.Swap", "method:Array.Reverse", "method:Array.Insert",
        "method:Array.RemoveAt", "function:Min", "function:Max",
        "function:Sum",
    ),
    "stdlib/types/bool.vl": (
        "module:bool", "class:Bool", "field:Bool.value", "method:Bool.OnAlloc",
        "method:Bool.Not", "method:Bool.IsTrue", "method:Bool.IsFalse",
        "method:Bool.And", "method:Bool.Or",
        "method:Bool.Xor", "method:Bool.Nand", "method:Bool.Nor",
        "method:Bool.Implies", "method:Bool.ToInt", "method:Bool.Equals",
    ),
    "stdlib/types/char.vl": (
        "module:char", "class:Char", "field:Char.value", "method:Char.OnAlloc",
        "method:Char.IsAlpha", "method:Char.IsDigit", "method:Char.IsAlnum",
        "method:Char.IsHexDigit", "method:Char.IsUpper", "method:Char.IsLower",
        "method:Char.IsSpace", "method:Char.IsWhitespace", "method:Char.IsAscii",
        "method:Char.IsControl", "method:Char.IsPrintable", "method:Char.ToUpper",
        "method:Char.ToLower", "method:Char.ToInt", "method:Char.HexValue",
        "method:Char.Equals",
    ),
    "stdlib/types/float.vl": (
        "module:float", "class:Float", "field:Float.value", "method:Float.OnAlloc",
        "method:Float.IsPositive", "method:Float.IsNegative", "method:Float.IsZero",
        "method:Float.Abs", "method:Float.Negate", "method:Float.Add",
        "method:Float.Sub", "method:Float.Mul", "method:Float.Div",
        "method:Float.Equals", "method:Float.GreaterThan", "method:Float.LessThan",
        "method:Float.GreaterOrEqual", "method:Float.LessOrEqual",
        "method:Float.MinWith", "method:Float.MaxWith", "method:Float.Clamp",
    ),
    "stdlib/types/int.vl": (
        "module:int", "class:Int", "field:Int.value", "method:Int.OnAlloc",
        "method:Int.Abs", "method:Int.Negate", "method:Int.IsPositive",
        "method:Int.IsNegative", "method:Int.IsZero", "method:Int.Add",
        "method:Int.Sub", "method:Int.Mul", "method:Int.Div", "method:Int.Mod",
        "method:Int.Square", "method:Int.IsEven", "method:Int.IsOdd",
        "method:Int.Equals", "method:Int.LessThan", "method:Int.GreaterThan",
        "method:Int.Compare", "method:Int.AbsDiff", "method:Int.MinWith",
        "method:Int.MaxWith", "method:Int.Clamp", "method:Int.Between",
        "method:Int.GcdWith",
    ),
    "stdlib/types/matrix.vl": (
        "module:matrix", "class:Matrix", "field:Matrix.data", "field:Matrix.rows",
        "field:Matrix.cols", "method:Matrix.OnAlloc", "method:Matrix.OnFree",
        "method:Matrix.Get", "method:Matrix.Set", "method:Matrix.Size",
        "method:Matrix.IsSquare", "method:Matrix.Fill", "method:Matrix.Sum",
        "method:Matrix.MulWith", "method:Matrix.Trace",
        "method:Matrix.AddScalar", "method:Matrix.Scale",
    ),
    "stdlib/types/string.vl": (
        "module:string", "class:String", "field:String.ptr", "field:String.len",
        "method:String.OnAlloc", "method:String.IsEmpty", "method:String.CharAt",
        "method:String.First", "method:String.Last", "method:String.Equals",
        "method:String.StartsWith", "method:String.EndsWith",
        "method:String.Contains", "method:String.Count", "method:String.IndexOf",
        "method:String.IndexOfFrom", "method:String.LastIndexOf",
        "method:String.CopyTo",
    ),
}


@dataclass(frozen=True)
class Declaration:
    key: str
    offset: int


@dataclass(frozen=True)
class DocumentationBlock:
    start: int
    end: int
    payload: str


def _parse(relative_path: str):
    path = ROOT / relative_path
    source = path.read_text(encoding="utf-8")
    program = Parser(Lexer(source, str(path)).tokenize(), str(path)).parse()
    return source, program


def _line_start_offset(source: str, line: int) -> int:
    starts = [0]
    for index, char in enumerate(source):
        if char == "\n":
            starts.append(index + 1)
    start = starts[line - 1]
    while start < len(source) and source[start] in " \t":
        start += 1
    return start


def _declarations(relative_path: str) -> tuple[str, list[Declaration]]:
    source, program = _parse(relative_path)
    declarations: list[Declaration] = []

    def add(key: str, node) -> None:
        assert node.location is not None, f"{relative_path}: {key} has no source location"
        declarations.append(Declaration(key, _line_start_offset(source, node.location.line)))

    for module in program.modules:
        add(f"module:{module.name}", module)
        for declaration in module.body:
            if isinstance(declaration, ClassDecl):
                add(f"class:{declaration.name}", declaration)
                for field in declaration.fields:
                    add(f"field:{declaration.name}.{field.name}", field)
                if declaration.on_alloc is not None:
                    add(f"method:{declaration.name}.OnAlloc", declaration.on_alloc)
                if declaration.on_free is not None:
                    add(f"method:{declaration.name}.OnFree", declaration.on_free)
                for method in declaration.methods:
                    add(f"method:{declaration.name}.{method.name}", method)
            elif isinstance(declaration, TypeDecl):
                add(f"type:{declaration.name}", declaration)
                for method in declaration.methods:
                    add(f"method:{declaration.name}.{method.name}", method)
            elif isinstance(declaration, FunctionDecl):
                add(f"function:{declaration.name}", declaration)
            elif isinstance(declaration, VarDecl):
                add(f"global:{declaration.name}", declaration)
            elif isinstance(declaration, AliasDecl):
                add(f"alias:{declaration.name}", declaration)
            elif isinstance(declaration, PrimitiveDecl):
                add(f"primitive:{declaration.name}", declaration)
    return source, declarations


def _documentation_blocks(source: str) -> list[DocumentationBlock]:
    blocks: list[DocumentationBlock] = []
    index = 0
    while index < len(source):
        if source.startswith("//", index):
            newline = min(
                (position for position in (source.find("\r", index), source.find("\n", index)) if position >= 0),
                default=len(source),
            )
            index = newline
            continue
        if source.startswith("/*", index):
            end = source.find("*/", index + 2)
            assert end >= 0, "compiler parsing should already reject unterminated blocks"
            marker_end = index + len("/*@docs")
            after_marker = source[marker_end:marker_end + 1]
            is_docs = source.startswith("/*@docs", index) and (
                not after_marker
                or after_marker.isspace()
                or source.startswith("*/", marker_end)
            )
            if is_docs:
                blocks.append(DocumentationBlock(index, end + 2, source[marker_end:end]))
            index = end + 2
            continue
        if source[index] in {'"', "'"}:
            quote = source[index]
            index += 1
            escaped = False
            while index < len(source) and source[index] not in "\r\n":
                char = source[index]
                index += 1
                if escaped:
                    escaped = False
                elif char == "\\":
                    escaped = True
                elif char == quote:
                    break
            continue
        index += 1
    return blocks


def _normalized_payload(payload: str) -> str:
    lines = payload.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    nonempty = [line for line in lines if line.strip()]
    indent = min((len(line) - len(line.lstrip(" \t")) for line in nonempty), default=0)
    return "\n".join(line[indent:].rstrip() for line in lines).strip()


def _assert_expected_inventory(relative_path: str) -> tuple[str, list[Declaration]]:
    source, declarations = _declarations(relative_path)
    actual = tuple(declaration.key for declaration in declarations)
    assert actual == EXPECTED_DECLARATIONS[relative_path]
    return source, declarations


def _assert_documented(group: str) -> None:
    for relative_path in GROUPS[group]:
        source, declarations = _assert_expected_inventory(relative_path)
        blocks = _documentation_blocks(source)
        associated: set[DocumentationBlock] = set()
        missing: list[str] = []
        for declaration in declarations:
            candidates = [
                block for block in blocks
                if block.end <= declaration.offset and source[block.end:declaration.offset].strip() == ""
            ]
            if not candidates:
                missing.append(declaration.key)
                continue
            block = max(candidates, key=lambda item: item.end)
            associated.add(block)
            payload = _normalized_payload(block.payload)
            assert len(payload) >= 20, f"{relative_path}: {declaration.key} has an empty or perfunctory docblock"
            lowered = payload.casefold()
            assert not any(word in lowered for word in ("todo", "tbd", "placeholder", "lorem ipsum")), (
                f"{relative_path}: {declaration.key} contains placeholder prose"
            )
        assert not missing, f"{relative_path}: missing source docs for {', '.join(missing)}"
        assert len(associated) == len(blocks), f"{relative_path}: orphan or duplicate documentation block"


def _assert_markdown_examples(group: str) -> None:
    compiled = 0
    for relative_path in GROUPS[group]:
        source, _ = _assert_expected_inventory(relative_path)
        for block in _documentation_blocks(source):
            payload = _normalized_payload(block.payload)
            fences = [line.strip() for line in payload.splitlines() if line.strip().startswith("```")]
            assert len(fences) % 2 == 0, f"{relative_path}: unbalanced Markdown fence"
            for index, fence in enumerate(fences):
                expected = "```vela" if index % 2 == 0 else "```"
                assert fence == expected, f"{relative_path}: examples must use fenced Vela Markdown"
            for example_index, match in enumerate(re.finditer(r"```vela\s*\n([\s\S]*?)```", payload), start=1):
                compile_source(
                    match.group(1),
                    str(ROOT / f".stdlib-doc-example-{group}-{example_index}.vl"),
                    project_root=ROOT,
                )
                compiled += 1
    assert compiled > 0, f"{group}: expected at least one complete Vela example"


def _assert_parse(group: str) -> None:
    for relative_path in GROUPS[group]:
        _assert_expected_inventory(relative_path)


def test_collections_docs_inventory():
    _assert_documented("collections")


def test_collections_examples():
    _assert_markdown_examples("collections")


def test_collections_parse():
    _assert_parse("collections")


def test_text_docs_inventory():
    _assert_documented("text")


def test_text_examples():
    _assert_markdown_examples("text")


def test_text_parse():
    _assert_parse("text")


def test_scalar_docs_inventory():
    _assert_documented("scalars")


def test_scalar_examples():
    _assert_markdown_examples("scalars")


def test_scalar_parse():
    _assert_parse("scalars")


def test_core_math_docs_inventory():
    _assert_documented("core_math")


def test_core_math_examples():
    _assert_markdown_examples("core_math")


def test_core_math_parse():
    _assert_parse("core_math")


@pytest.mark.parametrize("relative_path", sorted(EXPECTED_DECLARATIONS))
def test_inventory_all_standard_library_declarations(relative_path: str):
    _assert_expected_inventory(relative_path)


def test_inventory_declared_total_is_measured():
    assert sum(map(len, EXPECTED_DECLARATIONS.values())) == 187
