from __future__ import annotations

from pathlib import Path

import pytest

import src.main as compiler_main
import src.optimizer.peephole as peephole
from src.codegen.asm_emitter import AsmEmitter
from src.ir.instructions import IROp, IRInstr
from src.optimizer.devirtualizer import devirtualize
from src.optimizer.inliner import inline_functions
from src.semantic.inheritance import DESTROY_SLOT, VtableEntry, VtableInfo
from src.semantic.type_checker import TypeChecker
from tests.codegen_helpers import compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]

ONE_PREDICATE_SOURCE = """
module bool_performance {
    import stdlib::types::int::{Int};

    I16 main() {
        Int number = 0;
        B8 zero = number.IsZero();
        ret Cast<I16>(zero);
    }
}
"""

END_TO_END_SOURCE = """
module bool_e2e_performance {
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


def _compile_one_predicate():
    return compile_with_symbols(
        ONE_PREDICATE_SOURCE,
        str(ROOT / ".bool-performance.vl"),
        project_root=ROOT,
    )


def _body(name: str, *instructions: IRInstr) -> list[IRInstr]:
    return [
        IRInstr(op=IROp.LABEL, label=name),
        *instructions,
        IRInstr(op=IROp.RET),
    ]


class CapturingEmitter:
    """Stands in for the emitter to record the IR the optimizer hands it."""

    captured: dict[str, list[IRInstr]] = {}

    def __init__(self, _checker: TypeChecker) -> None:
        CapturingEmitter.captured = {}

    def emit(self, func_ir: dict[str, list[IRInstr]]) -> str:
        CapturingEmitter.captured.update(func_ir)
        return "captured"


def test_pipeline_inlines_a_predicate_into_a_b8_without_any_bool_object(monkeypatch):
    main_devirtualize_inputs: list[list[IRInstr]] = []

    def recording_devirtualize(
        instructions: list[IRInstr],
        vtables: dict[str, VtableInfo],
    ) -> list[IRInstr]:
        if instructions and instructions[0].label == "main":
            main_devirtualize_inputs.append(list(instructions))
        return devirtualize(instructions, vtables)

    monkeypatch.setattr(compiler_main, "AsmEmitter", CapturingEmitter)
    monkeypatch.setattr(compiler_main, "devirtualize", recording_devirtualize)

    assert compiler_main.compile_source(
        ONE_PREDICATE_SOURCE, str(ROOT / ".bool-performance.vl"), project_root=ROOT,
    ) == "captured"
    assert len(main_devirtualize_inputs) == 2
    main_ir = CapturingEmitter.captured["main"]
    # The predicate is inlined, and its B8 result needs no object, global or heap block.
    assert not any(instruction.op in (IROp.CALL, IROp.VCALL) for instruction in main_ir)
    assert not any(instruction.op == IROp.LOAD_GLOBAL_ADDR and "bool" in instruction.label
                   for instruction in main_ir)
    monkeypatch.undo()
    assert run_program(_compile_one_predicate())["registers"]["R0"]["dec"] == 1


def test_large_single_use_inline_policy_does_not_duplicate_multiple_callsites():
    callee = _body(
        "Large.Value",
        *(IRInstr(op=IROp.CONST, dest=f"value_{index}", imm=index)
          for index in range(58)),
    )
    one_call = _body(
        "one_call",
        IRInstr(op=IROp.CALL, label="Large.Value", arg_count=0),
    )
    two_calls = _body(
        "two_calls",
        IRInstr(op=IROp.CALL, label="Large.Value", arg_count=0),
        IRInstr(op=IROp.CALL, label="Large.Value", arg_count=0),
    )

    single_snapshot = {"one_call": one_call, "Large.Value": callee}
    multiple_snapshot = {"two_calls": two_calls, "Large.Value": callee}

    single_result = inline_functions(one_call, single_snapshot)
    multiple_result = inline_functions(two_calls, multiple_snapshot)

    assert not any(
        instruction.op == IROp.CALL and instruction.label == "Large.Value"
        for instruction in single_result
    )
    assert sum(
        instruction.op == IROp.CALL and instruction.label == "Large.Value"
        for instruction in multiple_result
    ) == 2


def test_large_single_use_inline_policy_counts_possible_virtual_calls():
    callee = _body(
        "Large.Value",
        *(IRInstr(op=IROp.CONST, dest=f"value_{index}", imm=index)
          for index in range(58)),
    )
    caller = _body(
        "caller",
        IRInstr(op=IROp.CALL, label="Large.Value", arg_count=0),
    )
    virtual_caller = _body(
        "virtual_caller",
        IRInstr(
            op=IROp.VCALL,
            src1="dynamic",
            label="Value",
            imm=0,
            arg_count=1,
        ),
    )
    snapshot = {
        "caller": caller,
        "virtual_caller": virtual_caller,
        "Large.Value": callee,
    }

    result = inline_functions(caller, snapshot)

    assert any(
        instruction.op == IROp.CALL and instruction.label == "Large.Value"
        for instruction in result
    )


def test_large_single_use_inline_policy_does_not_duplicate_nested_callsite():
    callee = _body(
        "Large.Value",
        *(IRInstr(op=IROp.CONST, dest=f"value_{index}", imm=index)
          for index in range(58)),
    )
    outer = _body(
        "Outer",
        IRInstr(op=IROp.CALL, label="Large.Value", arg_count=0),
    )
    caller = _body(
        "caller",
        IRInstr(op=IROp.CALL, label="Outer", arg_count=0),
        IRInstr(op=IROp.CALL, label="Outer", arg_count=0),
    )
    snapshot = {
        "caller": caller,
        "Outer": outer,
        "Large.Value": callee,
    }

    result = inline_functions(caller, snapshot)

    assert sum(
        instruction.op == IROp.CALL and instruction.label == "Large.Value"
        for instruction in result
    ) == 2


def test_end_to_end_single_use_targets_are_inlined_before_sroa(monkeypatch):
    main_sroa: dict[str, list[IRInstr]] = {}
    real_escape_analyze = compiler_main.escape_analyze

    def recording_escape_analyze(instrs: list[IRInstr]) -> list[IRInstr]:
        result = real_escape_analyze(instrs)
        if instrs and instrs[0].op == IROp.LABEL and instrs[0].label == "main":
            main_sroa["before"] = list(instrs)
            main_sroa["after"] = list(result)
        return result

    monkeypatch.setattr(compiler_main, "AsmEmitter", CapturingEmitter)
    monkeypatch.setattr(compiler_main, "escape_analyze", recording_escape_analyze)

    result = compiler_main.compile_source(
        END_TO_END_SOURCE,
        str(ROOT / ".bool-e2e-performance.vl"),
        project_root=ROOT,
    )

    assert result == "captured"
    main_ir = CapturingEmitter.captured["main"]
    # Every Vela call is inlined: only the runtime release of the array buffer stays.
    assert {instruction.label for instruction in main_ir if instruction.op == IROp.CALL} == {"__free"}
    assert not any(instruction.op == IROp.VCALL for instruction in main_ir)
    mallocs = {
        stage: sum(
            (instruction.op == IROp.CALL and instruction.label == "__malloc")
            or (instruction.op == IROp.ASM_INLINE and "BL __malloc" in instruction.asm_lines)
            for instruction in instructions
        )
        for stage, instructions in main_sroa.items()
    }
    # Bool and the other boxes are frame values: the array buffer is the only heap block.
    assert mallocs["before"] == 1
    assert mallocs["after"] <= mallocs["before"]
    monkeypatch.undo()
    snapshot = run_program(compiler_main.compile_source(
        END_TO_END_SOURCE, str(ROOT / ".bool-e2e-performance.vl"), project_root=ROOT,
    ))
    assert snapshot["registers"]["R0"]["dec"] == 3


def test_one_predicate_emission_prunes_unreachable_imported_methods():
    asm = _compile_one_predicate()
    labels = {line[:-1] for line in asm.splitlines() if line and not line[0].isspace() and line.endswith(":")}

    # Only the entry body survives: no imported method, no dispatcher, no allocator.
    assert labels == {"space", "main", asm.symbols.function("main"), asm.symbols.end()}
    assert len(asm.splitlines()) < 1000


def test_static_reachability_keeps_direct_lifecycle_recursion_global_and_asm_paths():
    func_ir = {
        "main": _body("main", IRInstr(op=IROp.CALL, label="imported_entry")),
        "imported_entry": _body(
            "imported_entry",
            IRInstr(op=IROp.CALL, label="recursive"),
            IRInstr(op=IROp.CALL, label="asm_global"),
            IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest="widget_vtable", label="__vtable_Widget"),
        ),
        "recursive": _body(
            "recursive",
            IRInstr(op=IROp.CALL, label="recursive"),
        ),
        "asm_global": _body(
            "asm_global",
            IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest="address", label="counter"),
            IRInstr(op=IROp.ASM_INLINE, asm_lines=["MOV R0, V7"]),
            IRInstr(op=IROp.CALL, label="__malloc", arg_count=1),
            IRInstr(op=IROp.CALL, label="__free", arg_count=1),
        ),
        "Widget.__destroy": _body(
            "Widget.__destroy",
            IRInstr(op=IROp.CALL, label="release_child"),
        ),
        "release_child": _body("release_child"),
        "Unused.__destroy": _body("Unused.__destroy"),
        "unreachable_import": _body("unreachable_import"),
    }

    emitter = AsmEmitter(TypeChecker())
    # A written vtable stores its destroy routine, which keeps the routine alive;
    # a vtable no code writes keeps nothing.
    emitter._tc.vtables["Widget"] = VtableInfo(
        "Widget", destroy=VtableEntry("__destroy", "Widget.__destroy", DESTROY_SLOT),
    )
    emitter._tc.vtables["Unused"] = VtableInfo(
        "Unused", destroy=VtableEntry("__destroy", "Unused.__destroy", DESTROY_SLOT),
    )
    pruned = emitter._prune_unreachable_functions(func_ir, "main")

    assert set(pruned) == {
        "main",
        "imported_entry",
        "recursive",
        "asm_global",
        "Widget.__destroy",
        "release_child",
    }
    assert pruned["asm_global"] is func_ir["asm_global"]
    assert emitter._compute_runtime_usage(pruned) == {
        "uses_syscall": False,
        "uses_vdispatch": False,
        "uses_malloc": True,
        "uses_free": True,
    }


def test_inline_asm_direct_call_keeps_its_target_but_not_comment_lookalikes():
    func_ir = {
        "main": _body(
            "main",
            IRInstr(
                op=IROp.ASM_INLINE,
                asm_lines=[
                    "/* BL block_comment_target",
                    "   BL block_comment_target */",
                    'TEXT V0, V0, "BL string_target", V255',
                    "BL asm_target // direct call",
                ],
            ),
        ),
        "asm_target": _body("asm_target"),
        "block_comment_target": _body("block_comment_target"),
        "string_target": _body("string_target"),
    }

    pruned = AsmEmitter(TypeChecker())._prune_unreachable_functions(func_ir, "main")

    assert set(pruned) == {"main", "asm_target"}
    emitter = AsmEmitter(TypeChecker())
    asm = emitter.emit(func_ir)
    target = emitter.symbols.function("asm_target")
    assert f"    BL {target}" in asm
    assert f"{target}:" in asm
    main_body = asm.split("_vela_f0:", 1)[1].split(f"{target}:", 1)[0]
    assert "SAVEM R14, [SP]" in main_body


def test_inline_asm_local_branch_does_not_disable_safe_pruning():
    func_ir = {
        "main": _body(
            "main",
            IRInstr(
                op=IROp.ASM_INLINE,
                asm_lines=["B local_done", "local_done:", "MOV R0, V0"],
            ),
        ),
        "unreachable": _body("unreachable"),
    }

    pruned = AsmEmitter(TypeChecker())._prune_unreachable_functions(func_ir, "main")

    assert set(pruned) == {"main"}
    asm = AsmEmitter(TypeChecker()).emit(func_ir)
    main_body = asm.split("_vela_f0:", 1)[1].split("_vela_end:", 1)[0]
    assert "SAVEM R14, [SP]" not in main_body


@pytest.mark.parametrize("asm_line", ("MOV PC, R0", "B V0"))
def test_inline_asm_dynamic_control_transfer_disables_pruning(asm_line):
    func_ir = {
        "main": _body(
            "main",
            IRInstr(op=IROp.ASM_INLINE, asm_lines=[asm_line]),
        ),
        "possible_target": _body("possible_target"),
    }

    emitter = AsmEmitter(TypeChecker())
    pruned = emitter._prune_unreachable_functions(func_ir, "main")

    assert pruned is func_ir
    assert all(emitter._compute_runtime_usage(func_ir).values())


def test_inline_asm_runtime_calls_enable_runtime_helpers_without_comment_false_positives():
    func_ir = {
        "main": _body(
            "main",
            IRInstr(
                op=IROp.ASM_INLINE,
                asm_lines=[
                    "BL __malloc",
                    "BL __free",
                    "/* BL __syscall",
                    "   BL __vdispatch */",
                    'TEXT V0, V0, "BL __syscall", V255',
                ],
            ),
        ),
    }
    emitter = AsmEmitter(TypeChecker())

    assert emitter._compute_runtime_usage(func_ir) == {
        "uses_syscall": False,
        "uses_vdispatch": False,
        "uses_malloc": True,
        "uses_free": True,
    }
    asm = emitter.emit(func_ir)
    assert f"\n{emitter.symbols.runtime('__malloc')}:" in asm
    assert f"\n{emitter.symbols.runtime('__free')}:" in asm


def test_inline_asm_vdispatch_keeps_possible_targets_and_full_vtables():
    func_ir = {
        "main": _body(
            "main",
            IRInstr(op=IROp.ASM_INLINE, asm_lines=["BL __vdispatch"]),
        ),
        "possible_virtual_target": _body("possible_virtual_target"),
    }
    emitter = AsmEmitter(TypeChecker())

    asm = emitter.emit(func_ir)

    assert f"{emitter.symbols.function('possible_virtual_target')}:" in asm
    assert f"\n{emitter.symbols.runtime('__vdispatch')}:" in asm
    assert emitter._full_vtables is True


def test_dynamic_inline_asm_enables_all_runtime_helpers_conservatively():
    func_ir = {
        "main": _body(
            "main",
            IRInstr(
                op=IROp.ASM_INLINE,
                asm_lines=["MOV R0, __malloc", "BL R0"],
            ),
        ),
    }
    emitter = AsmEmitter(TypeChecker())

    usage = emitter._compute_runtime_usage(func_ir)

    assert all(usage.values())
    asm = emitter.emit(func_ir)
    for label in ("__malloc", "__free", "__syscall", "__vdispatch"):
        assert f"\n{emitter.symbols.runtime(label)}:" in asm
    assert emitter._full_vtables is True


def test_unresolved_vcall_disables_function_pruning_conservatively():
    func_ir = {
        "main": _body(
            "main",
            IRInstr(op=IROp.PARAM, src1="unknown", imm=0),
            IRInstr(
                op=IROp.VCALL,
                dest="result",
                src1="unknown",
                label="Value",
                imm=0,
                arg_count=1,
            ),
        ),
        "possible_virtual_target": _body("possible_virtual_target"),
        "otherwise_unreachable": _body("otherwise_unreachable"),
    }

    pruned = AsmEmitter(TypeChecker())._prune_unreachable_functions(func_ir, "main")

    assert pruned is func_ir


def test_unique_virtual_target_requires_one_implementation_for_method_and_slot():
    shared_vtables = {
        "Left": VtableInfo(
            class_name="Left",
            class_size=2,
            entries=[
                VtableEntry("Value", "Shared_Value", 0),
                VtableEntry("Other", "Left_Other", 1),
            ],
        ),
        "Right": VtableInfo(
            class_name="Right",
            class_size=2,
            entries=[VtableEntry("Value", "Shared_Value", 0)],
        ),
    }
    call = IRInstr(
        op=IROp.VCALL,
        dest="result",
        src1="dynamic",
        label="Value",
        imm=0,
        arg_count=1,
    )
    polymorphic_vtables = {
        **shared_vtables,
        "Right": VtableInfo(
            class_name="Right",
            class_size=2,
            entries=[VtableEntry("Value", "Right_Value", 0)],
        ),
    }

    unique = compiler_main._devirtualize_unique_vcalls([call], shared_vtables)
    polymorphic = compiler_main._devirtualize_unique_vcalls([call], polymorphic_vtables)

    assert unique[0].op == IROp.CALL and unique[0].label == "Shared_Value"
    assert polymorphic[0] is call


def test_devirtualizer_propagates_alias_but_forgets_reassigned_receiver():
    vtables = {
        "Box": VtableInfo(
            class_name="Box",
            class_size=2,
            entries=[VtableEntry("Value", "Box_Value", 0)],
        ),
    }
    prefix = [
        IRInstr(op=IROp.CALL, dest="object", label="__malloc", arg_count=1),
        IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest="vtable", label="__vtable_Box"),
        IRInstr(op=IROp.STORE_16, src1="vtable", src2="object"),
        IRInstr(op=IROp.MOV, dest="alias", src1="object"),
    ]
    call = IRInstr(
        op=IROp.VCALL,
        dest="value",
        src1="alias",
        label="Value",
        imm=0,
        arg_count=1,
    )

    resolved = devirtualize([*prefix, call], vtables)
    reassigned = devirtualize(
        [*prefix, IRInstr(op=IROp.CONST, dest="alias", imm=0), call],
        vtables,
    )

    assert resolved[-1].op == IROp.CALL and resolved[-1].label == "Box_Value"
    assert reassigned[-1].op == IROp.VCALL


def test_mixed_concrete_classes_at_a_branch_merge_keep_virtual_dispatch():
    source = """
    module mixed_receiver {
        class Parent {
            I16 Value() { ret 1; }
        }
        class Child : Parent {
            I16 Value() { ret 2; }
        }
        // Objects of two classes meet only behind a pointer (§3.2).
        Ptr<Parent> choose(B8 flag) {
            if (flag) {
                ret Init<Ptr<Parent>>();
            }
            ret Init<Ptr<Child>>();
        }
        I16 main() {
            Ptr<Parent> child = choose(false);
            Ptr<Parent> parent = choose(true);
            I16 result = child.Value() * 10 + parent.Value();
            Free(child);
            Free(parent);
            ret result;
        }
    }
    """

    assembly = compiler_main.compile_source(source, "mixed-receiver.vl")
    assert run_program(assembly)["registers"]["R0"]["dec"] == 21


@pytest.mark.parametrize(
    ("pass_function", "lines", "expected_line"),
    (
        (
            peephole._fold_immediates,
            [
                "    MOV R1, V5",
                "    /* MOV R9, R1",
                "       remains comment text */",
                "    ADD R2, R0, R1",
                "    MOV R3, R1",
                'message = "literal // and /* markers */"',
            ],
            "    ADD R2, R0, V5",
        ),
        (
            peephole._collapse_mov_chains,
            [
                "    MOV R1, R7",
                "    /* MOV R9, R1",
                "       remains comment text */",
                "    MOV R2, R1",
                "    ADD R3, R0, R1",
                'message = "literal // and /* markers */"',
            ],
            "    MOV R2, R7",
        ),
    ),
)
def test_dataflow_peephole_pass_masks_each_snapshot_once(
    monkeypatch,
    pass_function,
    lines,
    expected_line,
):
    original = peephole.comment_free_lines
    calls = 0

    def counted_comment_free_lines(snapshot: list[str]) -> list[str]:
        nonlocal calls
        calls += 1
        return original(snapshot)

    monkeypatch.setattr(peephole, "comment_free_lines", counted_comment_free_lines)

    result = pass_function(lines)

    assert calls == 1
    assert expected_line in result
    assert lines[1] in result and lines[2] in result and lines[-1] in result


def test_peephole_comment_masking_scales_with_passes_not_candidate_count(monkeypatch):
    original = peephole.comment_free_lines
    calls = 0

    def counted_comment_free_lines(snapshot: list[str]) -> list[str]:
        nonlocal calls
        calls += 1
        return original(snapshot)

    monkeypatch.setattr(peephole, "comment_free_lines", counted_comment_free_lines)
    lines: list[str] = []
    for index in range(128):
        lines.extend(
            (
                f"block_{index}:",
                "    MOV R1, V5",
                "    // MOV R9, R1 is comment text",
                "    ADD R2, R0, R1",
            )
        )

    result = peephole.peephole_optimize(lines)

    assert result
    assert calls <= 12


@pytest.mark.parametrize(
    ("pass_function", "lines"),
    (
        (
            peephole._eliminate_self_mov,
            ["    /*", "    MOV R1, R1", "    */"],
        ),
        (
            peephole._fold_immediates,
            [
                "    /*",
                "    MOV R1, V9",
                "    */",
                "    ADD R2, R0, R1",
                "    MOV PC, R14",
            ],
        ),
        (
            peephole._collapse_mov_chains,
            [
                "    /*",
                "    MOV R1, target",
                "    */",
                "    MOV R2, R1",
                "    MOV PC, R14",
            ],
        ),
        (
            peephole._collapse_to_maxmin,
            [
                "    /*",
                "    CMP R1, R2",
                "    MOVGT R0, R1",
                "    MOVLE R0, R2",
                "    */",
            ],
        ),
    ),
)
def test_peephole_never_optimizes_instruction_shaped_block_comments(
    pass_function,
    lines,
):
    assert pass_function(lines) == lines


@pytest.mark.parametrize(("asm_lines", "inlined"), (
    (["MOV R0, V7", "BL __malloc"], True),
    (["again:", "B again"], False),
    (["MOV PC, R14"], False),
    (["BL R0"], False),
    (["PUSH R4"], False),
    (["MOV R0, R14"], False),
    (["MOV R0, LR"], False),
    (["MOV SP, R11"], False),
    (["SAVEM R1, [SP]"], False),
))
def test_inliner_copies_only_straight_line_inline_asm(asm_lines, inlined):
    # A label or a jump has one identity; a straight-line block acts like a call.
    callee = _body("Asm.Body", IRInstr(op=IROp.ASM_INLINE, asm_lines=asm_lines))
    caller = _body("caller", IRInstr(op=IROp.CALL, label="Asm.Body", arg_count=0))

    result = inline_functions(caller, {"caller": caller, "Asm.Body": callee})

    assert any(i.op == IROp.CALL and i.label == "Asm.Body" for i in result) is not inlined
