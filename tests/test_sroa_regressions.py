"""Runtime and IR regressions for scalar replacement and allocation joins."""
from __future__ import annotations

from pathlib import Path

import pytest

import src.main as compiler_main
from src.ir.instructions import IRInstr, IROp
from src.optimizer.devirtualizer import devirtualize
from src.optimizer.escape_analysis import (
    _coalesce_alternative_allocations,
    escape_analyze,
)
from src.semantic.inheritance import VtableEntry, VtableInfo
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def _box_program(main_body: str, declarations: str = "") -> str:
    return f"""
    module test {{
        class Box {{
            [[visible]] I16 value;
            OnAlloc(I16 v) {{ value = v; }}
            Ptr<I16> ValuePtr() {{ ret &value; }}
        }}
        {declarations}
        I16 main() {{ {main_body} }}
    }}
    """


_BORROWED_CHOOSER = """
I16 choose(I16 flag, Ptr<Box> borrowed, I16 depth) {
    if (depth > 0) { ret choose(flag, borrowed, depth - 1); }
    Ptr<Box> selected = borrowed;
    if (flag != 0) { selected = Init<Ptr<Box>>(v: 37); }
    ret selected.value;
}
"""

RTL_CASES = [
    (
        "field_pointer_escapes_to_recursive_call",
        _box_program(
            "Ptr<Box> b = Init<Ptr<Box>>(v: 37); "
            "Ptr<I16> fp = b.ValuePtr(); ret Read(fp, 1);",
            "I16 Read(Ptr<I16> p, I16 depth) { "
            "if (depth > 0) { ret Read(p, depth - 1); } ret *p; }",
        ),
        37,
    ),
    (
        "field_pointer_alias_read",
        _box_program(
            "Ptr<Box> b = Init<Ptr<Box>>(v: 37); "
            "Ptr<I16> fp = b.ValuePtr(); ret *fp;"
        ),
        37,
    ),
    (
        "field_pointer_alias_write",
        _box_program(
            "Ptr<Box> b = Init<Ptr<Box>>(v: 37); "
            "Ptr<I16> fp = b.ValuePtr(); *fp = 19; ret b.value;"
        ),
        19,
    ),
    (
        "borrowed_object_join_false",
        _box_program(
            "Ptr<Box> b = Init<Ptr<Box>>(v: 11); ret choose(0, b, 1);",
            _BORROWED_CHOOSER,
        ),
        11,
    ),
    (
        "borrowed_object_join_true",
        _box_program(
            "Ptr<Box> b = Init<Ptr<Box>>(v: 11); ret choose(1, b, 1);",
            _BORROWED_CHOOSER,
        ),
        37,
    ),
    (
        "loop_retains_previous_dynamic_instance",
        _box_program("""
            Ptr<Box> previous;
            I16 i = 0;
            I16 result = 99;
            while (i < 2) {
                Ptr<Box> current = Init<Ptr<Box>>(v: i);
                if (i == 0) { previous = current; }
                else { result = previous.value; }
                i++;
            }
            ret result;
        """),
        0,
    ),
    (
        "uninlined_constructor_keeps_initialization",
        "module test { class Box { [[visible]] I16 value; "
        "OnAlloc(I16 v) { value = v; "
        + "value = value + 1; " * 20
        + "} } I16 main() { Ptr<Box> b = Init<Ptr<Box>>(v: 17); ret b.value; } }",
        37,
    ),
    (
        "byte_alias_preserves_other_word_byte",
        _box_program(
            "Ptr<Box> b = Init<Ptr<Box>>(v: 4660); "
            "Ptr<U8> first = Cast<Ptr<U8>>(b.ValuePtr()); "
            "*first = 255; ret b.value;"
        ),
        4863,  # Little-endian partial write: 0x1234 becomes 0x12ff.
    ),
    (
        "same_object_different_field_join",
        """
        module test {
            I16 flag = 0;
            class Box {
                I16 x; I16 y;
                OnAlloc() { x = 11; y = 37; }
                Ptr<I16> XPtr() { ret &x; }
                Ptr<I16> YPtr() { ret &y; }
            }
            I16 main() {
                Ptr<Box> b = Init<Ptr<Box>>();
                Ptr<I16> p = b.XPtr();
                if (flag != 0) { p = b.YPtr(); }
                ret *p;
            }
        }
        """,
        11,
    ),
    (
        "borrowed_field_address_join",
        _box_program(
            "Ptr<Box> b = Init<Ptr<Box>>(v: 37); Ptr<I16> p = &other; "
            "if (flag != 0) { p = b.ValuePtr(); } ret *p;",
            "I16 flag = 0; I16 other = 11;",
        ),
        11,
    ),
    (
        "object_self_assignment",
        _box_program("Ptr<Box> b = Init<Ptr<Box>>(v: 37); b = b; ret b.value;"),
        37,
    ),
    (
        "field_address_self_assignment",
        _box_program(
            "Ptr<Box> b = Init<Ptr<Box>>(v: 37); "
            "Ptr<I16> p = b.ValuePtr(); p = p; ret *p;"
        ),
        37,
    ),
]


@pytest.mark.parametrize("case,source,expected", RTL_CASES, ids=[c[0] for c in RTL_CASES])
def test_scalar_replacement_matches_real_rtl(
    case: str, source: str, expected: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # These deliberately omit Free: its pointer/null comparison can mask an
    # unsound scalarization. The objects remain valid until program termination.
    # The second compilation is a diagnostic reference, never a runtime fallback.
    for scalar_replacement in (True, False):
        with monkeypatch.context() as patch:
            if not scalar_replacement:
                patch.setattr(compiler_main, "escape_analyze", lambda instrs: instrs)
            assembly = compiler_main.compile_source(
                source, str(tmp_path / f"{case}.vl"), project_root=ROOT
            )
        snapshot = run_program(assembly, max_cycles=100_000, timeout=20)
        assert snapshot["registers"]["R0"]["dec"] == expected, (
            case, scalar_replacement, snapshot
        )


@pytest.mark.parametrize("flag,expected", [(0, 11), (1, 37)])
def test_devirtualization_keeps_distinct_receiver_types_at_join(
    flag: int, expected: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = f"""
    module probe {{
        class Base {{ I16 Value() {{ ret 11; }} }}
        class Child : Base {{ I16 Value() {{ ret 37; }} }}
        I16 choose(I16 flag, I16 depth) {{
            if (depth > 0) {{ ret choose(flag, depth - 1); }}
            Ptr<Base> base = Init<Ptr<Base>>();
            Ptr<Child> child = Init<Ptr<Child>>();
            Ptr<Base> selected = base;
            if (flag != 0) {{ selected = child; }}
            I16 result = selected.Value();
            Free(child);
            Free(base);
            ret result;
        }}
        I16 main() {{ ret choose({flag}, 1); }}
    }}
    """
    for devirtualization in (True, False):
        with monkeypatch.context() as patch:
            if not devirtualization:
                patch.setattr(compiler_main, "devirtualize", lambda instrs, _vtables: instrs)
            assembly = compiler_main.compile_source(
                source, str(tmp_path / "receiver_join.vl"), project_root=ROOT
            )
        snapshot = run_program(assembly, max_cycles=100_000, timeout=20)
        assert snapshot["registers"]["R0"]["dec"] == expected, (
            flag, devirtualization, snapshot
        )


@pytest.mark.parametrize("case,body,expected", [
    (
        "loop_carried_receiver_changes_class",
        """
        I16 main() {
            Ptr<Base> base = Init<Ptr<Base>>();
            Ptr<Child> child = Init<Ptr<Child>>();
            Ptr<Base> receiver = base;
            I16 total = 0; I16 i = 0;
            while (i < 2) {
                total += receiver.Value();
                receiver = child;
                i++;
            }
            Free(child); Free(base);
            ret total;
        }
        """,
        48,
    ),
    (
        "noninlined_call_mutates_receiver_vtable",
        """
        U0 setTable(Ptr<Base> b, Ptr<Child> c) {
            ASM([[in]] R0 = b; [[in]] R1 = c;) {
                MOVM R2, [R1]
                SAVEM R2, [R0]
            }
        }
        I16 main() {
            Ptr<Base> base = Init<Ptr<Base>>();
            Ptr<Child> child = Init<Ptr<Child>>();
            setTable(base, child);
            I16 result = base.Value();
            Free(base); Free(child);
            ret result;
        }
        """,
        37,
    ),
])
def test_devirtualization_preserves_loop_and_callee_memory_effects(
    case: str, body: str, expected: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = (
        "module probe { class Base { I16 Value() { ret 11; } } "
        "class Child : Base { I16 Value() { ret 37; } } " + body + "}"
    )
    for enabled in (True, False):
        with monkeypatch.context() as patch:
            if not enabled:
                patch.setattr(compiler_main, "devirtualize", lambda instrs, _vtables: instrs)
            assembly = compiler_main.compile_source(
                source, str(tmp_path / f"{case}.vl"), project_root=ROOT
            )
        snapshot = run_program(assembly, max_cycles=100_000, timeout=20)
        assert snapshot["registers"]["R0"]["dec"] == expected, (case, enabled, snapshot)


def _ir(op: IROp, **kwargs) -> IRInstr:
    return IRInstr(op=op, **kwargs)


def _alternative_allocations(case: str) -> list[IRInstr]:
    """Build two fully initialized return arms with one targeted variation."""
    sizes = [4, 4]
    widths = [IROp.STORE_16, IROp.STORE_16]
    tables = ["__vtable_Box", "__vtable_Box"]
    if case == "different_size":
        sizes[1], widths[1] = 3, IROp.STORE_8
    if case == "different_class":
        tables[1] = "__vtable_Other"
    if case == "byte_truncation":
        sizes, widths = [3, 3], [IROp.STORE_8, IROp.STORE_8]
    code = [
        _ir(IROp.CONST, dest="zero", imm=0),
        _ir(IROp.CONST, dest="borrowed", imm=300),
        _ir(IROp.CONST, dest="borrowedval", imm=5),
        _ir(IROp.STORE_16, src1="borrowedval", src2="borrowed"),
        _ir(IROp.CONST, dest="size0", imm=sizes[0]),
        _ir(IROp.CONST, dest="size1", imm=sizes[1]),
        _ir(IROp.CMP, src1="flag", src2="zero"),
        _ir(IROp.BRANCH_EQ, label="arm1"),
    ]
    if case in {"null_collector_arm", "borrowed_collector_arm"}:
        code.insert(6, _ir(
            IROp.MOV, dest="collector",
            src1="zero" if case == "null_collector_arm" else "borrowed",
        ))
    for arm in (0, 1):
        root, vt, offset, address, value = (
            f"{name}{arm}" for name in ("root", "vt", "off", "addr", "val")
        )
        if arm:
            code.append(_ir(IROp.LABEL, label="arm1"))
        code.extend([
            _ir(IROp.PARAM, src1=f"size{arm}", imm=0),
            _ir(IROp.CALL, dest=root, label="__malloc", arg_count=1),
            _ir(IROp.LOAD_GLOBAL_ADDR, dest=vt, label=tables[arm]),
            _ir(IROp.STORE_16, src1=vt, src2=root),
            _ir(IROp.CONST, dest=offset, imm=2),
            _ir(IROp.ADD, dest=address, src1=root, src2=offset),
            _ir(IROp.CONST, dest=value,
                imm=257 if case == "byte_truncation" else (11, 37)[arm]),
            _ir(widths[arm], src1=value, src2=address),
        ])
        if case == "captured_register_overwrite":
            code.append(_ir(IROp.CONST, dest=value, imm=99))
        elif case == "multiple_stores":
            code.extend([_ir(IROp.CONST, dest=value, imm=19 + arm),
                         _ir(widths[arm], src1=value, src2=address)])
        elif case == "retained_alias":
            code.append(_ir(IROp.MOV, dest="retained", src1=root))
        elif case == "address_redefinition":
            code.extend([_ir(IROp.MOV, dest=address, src1="borrowed"),
                         _ir(widths[arm], src1=value, src2=address)])
        elif case == "pointer_redefinition":
            code.extend([
                _ir(IROp.MOV, dest=f"alias{arm}", src1=root),
                _ir(IROp.MOV, dest=f"alias{arm}", src1="borrowed"),
                _ir(IROp.ADD, dest=f"aliasaddr{arm}", src1=f"alias{arm}", src2=offset),
                _ir(widths[arm], src1=value, src2=f"aliasaddr{arm}"),
            ])
        elif case == "constant_redefinition":
            code.extend([
                _ir(IROp.MOV, dest=offset, src1="borrowedval"),
                _ir(IROp.ADD, dest=f"otheraddr{arm}", src1=root, src2=offset),
                _ir(widths[arm], src1=value, src2=f"otheraddr{arm}"),
            ])
        elif case == "vtable_redefinition":
            code.extend([_ir(IROp.CONST, dest=vt, imm=42),
                         _ir(IROp.STORE_16, src1=vt, src2=root)])
        elif case == "constructor_exit":
            code.extend([_ir(IROp.BRANCH, label=f"ctorend{arm}"),
                         _ir(IROp.LABEL, label=f"ctorend{arm}")])
        elif case == "intervening_call":
            code.append(_ir(IROp.CALL, dest=f"side{arm}", label="touch", arg_count=0))
        elif case == "duplicate_allocation_root":
            code.extend([_ir(IROp.PARAM, src1=f"size{arm}", imm=0),
                         _ir(IROp.CALL, dest=root, label="__malloc", arg_count=1)])
        elif case == "mixed_widths":
            code.extend([_ir(IROp.CONST, dest=f"byte{arm}", imm=255),
                         _ir(IROp.STORE_8, src1=f"byte{arm}", src2=address)])
        elif case == "collector_use_before_join":
            code.append(_ir(IROp.MOV, dest=f"early{arm}", src1="collector"))
        code.extend([_ir(IROp.MOV, dest="collector", src1=root),
                     _ir(IROp.BRANCH, label="join")])
    if case == "extra_join_predecessor":
        code[7:7] = [_ir(IROp.CMP, src1="flag", src2="zero"),
                     _ir(IROp.BRANCH_LT, label="join")]
    if case == "fallthrough_join":
        code.pop()
    code.extend([
        _ir(IROp.LABEL, label="join"),
        _ir(IROp.CONST, dest="endoff", imm=2),
        _ir(IROp.ADD, dest="endaddr", src1="collector", src2="endoff"),
        _ir(IROp.LOAD_8 if case == "byte_truncation" else IROp.LOAD_16,
            dest="result", src1="endaddr"),
    ])
    if case == "retained_alias":
        code.extend([
            _ir(IROp.ADD, dest="retaddr", src1="retained", src2="endoff"),
            _ir(IROp.LOAD_16, dest="retvalue", src1="retaddr"),
            _ir(IROp.ADD, dest="result", src1="result", src2="retvalue"),
        ])
    code.append(_ir(IROp.RET, src1="result"))
    return code


def _execute_ir(code: list[IRInstr], flag: int) -> tuple[int, int, tuple[str, ...]]:
    """Bounded unit model, separate from the real-RTL tests above.

    Compare payloads, unrelated borrowed memory and dynamic call order. Missing
    register definitions and unsupported instructions fail rather than default.
    """
    registers = {"flag": flag}
    memory: dict[int, int] = {}
    labels = {instr.label: index for index, instr in enumerate(code)
              if instr.op == IROp.LABEL}
    calls: list[str] = []
    parameters: dict[int, int] = {}
    pc, heap, comparison = 0, 2048, 0

    def read(register: str | None) -> int:
        assert register in registers, ("undefined register", register)
        return registers[register]

    for _ in range(1000):
        instr = code[pc]
        pc += 1
        op = instr.op
        if op == IROp.LABEL:
            continue
        if op == IROp.CONST:
            registers[instr.dest] = int(instr.imm) & 0xFFFF
        elif op == IROp.MOV:
            registers[instr.dest] = read(instr.src1)
        elif op == IROp.LOAD_GLOBAL_ADDR:
            registers[instr.dest] = 1000 if instr.label == "__vtable_Box" else 1002
        elif op in {IROp.ADD, IROp.AND}:
            left, right = read(instr.src1), read(instr.src2)
            registers[instr.dest] = (left + right if op == IROp.ADD else left & right) & 0xFFFF
        elif op == IROp.PARAM:
            parameters[instr.imm or 0] = read(instr.src1)
        elif op == IROp.CALL:
            calls.append(instr.label)
            if instr.label == "__malloc":
                registers[instr.dest] = heap
                heap += max(4, parameters[0])
            elif instr.label == "touch":
                registers[instr.dest] = 77
            elif instr.label != "__free":
                pytest.fail(f"Unsupported call: {instr}")
            parameters = {}
        elif op in {IROp.STORE_8, IROp.STORE_16}:
            address, value = read(instr.src2), read(instr.src1)
            memory[address] = value & 0xFF
            if op == IROp.STORE_16:
                memory[(address + 1) & 0xFFFF] = (value >> 8) & 0xFF
        elif op in {IROp.LOAD_8, IROp.LOAD_16}:
            address = read(instr.src1)
            registers[instr.dest] = memory.get(address, 0)
            if op == IROp.LOAD_16:
                registers[instr.dest] |= memory.get((address + 1) & 0xFFFF, 0) << 8
        elif op == IROp.CMP:
            comparison = read(instr.src1) - read(instr.src2)
        elif op == IROp.BRANCH:
            pc = labels[instr.label]
        elif op == IROp.BRANCH_EQ:
            if comparison == 0:
                pc = labels[instr.label]
        elif op == IROp.BRANCH_LT:
            if comparison < 0:
                pc = labels[instr.label]
        elif op == IROp.RET:
            borrowed = memory.get(300, 0) | memory.get(301, 0) << 8
            return read(instr.src1), borrowed, tuple(calls)
        else:
            pytest.fail(f"Unsupported instruction: {instr}")
    pytest.fail("IR execution exceeded the 1000-instruction bound")


COALESCING_CASES = [
    ("canonical", True),
    ("captured_register_overwrite", True),
    ("multiple_stores", True),
    ("byte_truncation", True),
    ("constructor_exit", True),
    ("retained_alias", False),
    ("address_redefinition", False),
    ("pointer_redefinition", False),
    ("constant_redefinition", False),
    ("vtable_redefinition", False),
    ("intervening_call", False),
    ("duplicate_allocation_root", False),
    ("mixed_widths", False),
    ("different_size", False),
    ("different_class", False),
    ("null_collector_arm", False),
    ("borrowed_collector_arm", False),
    ("extra_join_predecessor", False),
    ("fallthrough_join", False),
]


def _malloc_count(code: list[IRInstr]) -> int:
    return sum(instr.op == IROp.CALL and instr.label == "__malloc" for instr in code)


@pytest.mark.parametrize("case,coalesces", COALESCING_CASES)
def test_allocation_join_preserves_both_arms(case: str, coalesces: bool) -> None:
    original = _alternative_allocations(case)
    transformed = _coalesce_alternative_allocations(original)
    assert _malloc_count(original) - _malloc_count(transformed) == int(coalesces)
    for flag in (0, 1):
        assert _execute_ir(transformed, flag) == _execute_ir(original, flag)


@pytest.mark.parametrize("case", ["collector_use_before_join", "interior_entry", "interior_backedge"])
def test_allocation_join_rejects_unproven_control_flow(case: str) -> None:
    original = _alternative_allocations(
        case if case == "collector_use_before_join" else "constructor_exit"
    )
    if case == "interior_entry":
        original.insert(0, _ir(IROp.BRANCH_LT, label="ctorend0"))
    elif case == "interior_backedge":
        label = next(index for index, instr in enumerate(original)
                     if instr.op == IROp.LABEL and instr.label == "ctorend0")
        original.insert(label + 1, _ir(IROp.BRANCH, label="ctorend0"))
    # These include an undefined collector and a nonterminating initializer;
    # neither is executable evidence that permits a speculative rewrite.
    assert _coalesce_alternative_allocations(original) == original


def test_allocation_join_in_outer_loop_preserves_dynamic_allocations() -> None:
    original = [
        _ir(IROp.CONST, dest="total", imm=0),
        _ir(IROp.CONST, dest="one", imm=1),
        _ir(IROp.CONST, dest="limit", imm=2),
        _ir(IROp.LABEL, label="loop"),
        *_alternative_allocations("canonical")[:-1],
        _ir(IROp.ADD, dest="total", src1="total", src2="result"),
        _ir(IROp.ADD, dest="flag", src1="flag", src2="one"),
        _ir(IROp.CMP, src1="flag", src2="limit"),
        _ir(IROp.BRANCH_LT, label="loop"),
        _ir(IROp.RET, src1="total"),
    ]
    transformed = _coalesce_alternative_allocations(original)
    assert _malloc_count(original) == 2
    assert _malloc_count(transformed) == 1
    expected = (48, 5, ("__malloc", "__malloc"))
    assert _execute_ir(original, 0) == expected
    assert _execute_ir(transformed, 0) == expected


def _scalar_allocation(byte_field: bool = False) -> list[IRInstr]:
    return [
        _ir(IROp.CONST, dest="size", imm=3 if byte_field else 4),
        _ir(IROp.PARAM, src1="size", imm=0),
        _ir(IROp.CALL, dest="object", label="__malloc", arg_count=1),
        _ir(IROp.LOAD_GLOBAL_ADDR, dest="table", label="__vtable_Box"),
        _ir(IROp.STORE_16, src1="table", src2="object"),
        _ir(IROp.CONST, dest="offset", imm=2),
        _ir(IROp.ADD, dest="address", src1="object", src2="offset"),
        _ir(IROp.CONST, dest="value", imm=257),
        _ir(IROp.STORE_8 if byte_field else IROp.STORE_16, src1="value", src2="address"),
        _ir(IROp.MOV, dest="alias", src1="object"),
        _ir(IROp.ADD, dest="alias_address", src1="alias", src2="offset"),
        _ir(IROp.LOAD_8 if byte_field else IROp.LOAD_16, dest="result", src1="alias_address"),
        _ir(IROp.PARAM, src1="object", imm=0),
        _ir(IROp.CALL, label="__free", arg_count=1),
        _ir(IROp.RET, src1="result"),
    ]


@pytest.mark.parametrize("byte_field,expected", [(False, 257), (True, 1)])
def test_supported_scalar_replacement_still_eliminates_lifecycle(
    byte_field: bool, expected: int
) -> None:
    original = _scalar_allocation(byte_field)
    transformed = escape_analyze(original)
    assert _execute_ir(original, 0) == (expected, 0, ("__malloc", "__free"))
    assert _execute_ir(transformed, 0) == (expected, 0, ())
    assert not any(instr.op in {
        IROp.CALL, IROp.LOAD_8, IROp.LOAD_16, IROp.STORE_8, IROp.STORE_16
    } for instr in transformed)
    assert any(instr.dest and instr.dest.startswith("__scalar_") for instr in transformed)


@pytest.mark.parametrize("case,expected", [
    ("shared_size_constant", 261),
    ("shared_vtable_address", 1257),
    ("object_alias_self_assignment", 257),
    ("free_through_alias", 257),
])
def test_scalar_replacement_preserves_shared_definitions_and_aliases(
    case: str, expected: int
) -> None:
    original = _scalar_allocation()
    if case in {"shared_size_constant", "shared_vtable_address"}:
        original.insert(-1, _ir(
            IROp.ADD, dest="result", src1="result",
            src2="size" if case == "shared_size_constant" else "table",
        ))
    elif case == "object_alias_self_assignment":
        alias_definition = next(index for index, instr in enumerate(original)
                                if instr.op == IROp.MOV and instr.dest == "alias")
        original.insert(alias_definition + 1, _ir(IROp.MOV, dest="alias", src1="alias"))
    elif case == "free_through_alias":
        free_parameter = next(index for index, instr in enumerate(original)
                              if instr.op == IROp.PARAM and instr.src1 == "object")
        original[free_parameter] = _ir(IROp.PARAM, src1="alias", imm=0)
    transformed = escape_analyze(original)
    assert _execute_ir(original, 0) == (expected, 0, ("__malloc", "__free"))
    assert _execute_ir(transformed, 0) == (expected, 0, ())
    assert not any(instr.op == IROp.CALL for instr in transformed)


def _dispatch_tables() -> dict[str, VtableInfo]:
    return {
        name: VtableInfo(class_name=name, class_size=4,
                         entries=[VtableEntry("Value", f"{name}_Value", 0)])
        for name in ("Base", "Child")
    }


def _dispatch_object(register: str, class_name: str) -> list[IRInstr]:
    return [
        _ir(IROp.CONST, dest=f"{register}_size", imm=4),
        _ir(IROp.PARAM, src1=f"{register}_size", imm=0),
        _ir(IROp.CALL, dest=register, label="__malloc", arg_count=1),
        _ir(IROp.LOAD_GLOBAL_ADDR, dest=f"{register}_table", label=f"__vtable_{class_name}"),
        _ir(IROp.STORE_16, src1=f"{register}_table", src2=register),
    ]


def _dispatch_call(receiver: str) -> IRInstr:
    return _ir(IROp.VCALL, dest="result", src1=receiver,
               label="Value", imm=0, arg_count=1)


@pytest.mark.parametrize("alternative,direct", [
    ("Base", True), ("Child", False), ("borrowed", False), ("null", False),
])
def test_devirtualization_requires_agreement_from_each_predecessor(
    alternative: str, direct: bool
) -> None:
    original = [
        _ir(IROp.CMP, src1="flag", src2="zero"),
        _ir(IROp.BRANCH_EQ, label="second"),
        *_dispatch_object("first", "Base"),
        _ir(IROp.MOV, dest="receiver", src1="first"),
        _ir(IROp.BRANCH, label="join"),
        _ir(IROp.LABEL, label="second"),
    ]
    if alternative in {"Base", "Child"}:
        original.extend(_dispatch_object("second", alternative))
        original.append(_ir(IROp.MOV, dest="receiver", src1="second"))
    elif alternative == "borrowed":
        original.append(_ir(IROp.MOV, dest="receiver", src1="__arg0"))
    else:
        original.append(_ir(IROp.CONST, dest="receiver", imm=0))
    original.extend([
        _ir(IROp.BRANCH, label="join"),
        _ir(IROp.LABEL, label="join"),
        _dispatch_call("receiver"),
    ])
    result = devirtualize(original, _dispatch_tables())
    assert result[-1].op == (IROp.CALL if direct else IROp.VCALL)
    assert result[-1].label == ("Base_Value" if direct else "Value")


@pytest.mark.parametrize("effect,direct", [
    ("self_assignment", True),
    ("bounded_payload_store", True),
    ("unknown_store", False),
    ("alias_vtable_store", False),
    ("unknown_call", False),
])
def test_devirtualization_accounts_for_alias_and_memory_effects(
    effect: str, direct: bool
) -> None:
    original = _dispatch_object("object", "Base")
    if effect == "self_assignment":
        original.append(_ir(IROp.MOV, dest="object", src1="object"))
    elif effect == "bounded_payload_store":
        original.extend([
            _ir(IROp.CONST, dest="offset", imm=2),
            _ir(IROp.ADD, dest="address", src1="object", src2="offset"),
            _ir(IROp.STORE_16, src1="value", src2="address"),
        ])
    elif effect == "unknown_store":
        original.append(_ir(IROp.STORE_16, src1="value", src2="__arg0"))
    elif effect == "alias_vtable_store":
        original.extend([
            _ir(IROp.MOV, dest="alias", src1="object"),
            _ir(IROp.LOAD_GLOBAL_ADDR, dest="new_table", label="__vtable_Child"),
            _ir(IROp.STORE_16, src1="new_table", src2="alias"),
        ])
    else:
        original.append(_ir(IROp.CALL, label="unknown", arg_count=0))
    original.append(_dispatch_call("object"))
    result = devirtualize(original, _dispatch_tables())
    assert result[-1].op == (IROp.CALL if direct else IROp.VCALL)
    assert result[-1].label == ("Base_Value" if direct else "Value")


@pytest.mark.parametrize("second_class,direct", [("Base", True), ("Child", False)])
def test_devirtualization_merges_vtable_value_definitions(
    second_class: str, direct: bool
) -> None:
    original = [
        _ir(IROp.CMP, src1="flag", src2="zero"),
        _ir(IROp.BRANCH_EQ, label="second"),
        _ir(IROp.LOAD_GLOBAL_ADDR, dest="table", label="__vtable_Base"),
        _ir(IROp.BRANCH, label="join"),
        _ir(IROp.LABEL, label="second"),
        _ir(IROp.LOAD_GLOBAL_ADDR, dest="table", label=f"__vtable_{second_class}"),
        _ir(IROp.BRANCH, label="join"),
        _ir(IROp.LABEL, label="join"),
        _ir(IROp.CALL, dest="object", label="__malloc", arg_count=1),
        _ir(IROp.STORE_16, src1="table", src2="object"),
        _dispatch_call("object"),
    ]
    result = devirtualize(original, _dispatch_tables())
    assert result[-1].op == (IROp.CALL if direct else IROp.VCALL)
    assert result[-1].label == ("Base_Value" if direct else "Value")


def test_devirtualization_ignores_unreachable_conflicting_definition() -> None:
    original = [
        *_dispatch_object("object", "Base"),
        _ir(IROp.BRANCH, label="live"),
        _ir(IROp.LABEL, label="dead"),
        *_dispatch_object("other", "Child"),
        _ir(IROp.MOV, dest="object", src1="other"),
        _ir(IROp.BRANCH, label="live"),
        _ir(IROp.LABEL, label="live"),
        _dispatch_call("object"),
    ]
    result = devirtualize(original, _dispatch_tables())
    assert result[-1].op == IROp.CALL
    assert result[-1].label == "Base_Value"
