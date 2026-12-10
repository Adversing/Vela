from src.ir.instructions import IROp, IRInstr
from src.optimizer.constant_folder import constant_fold
from src.optimizer.asm_comments import comment_free_lines, mask_de1_comments
from src.optimizer.dead_code import _asm_read_regs, eliminate_dead_code
from src.optimizer.escape_analysis import escape_analyze
from src.optimizer.peephole import peephole_optimize
from src.optimizer.strength_reduction import strength_reduce


def _last_const_imm(instrs: list[IRInstr]) -> int:
    consts = [instr for instr in instrs if instr.op == IROp.CONST]
    assert consts
    return int(consts[-1].imm)


def test_constant_fold_signed_division_truncates_toward_zero():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="a", imm=-3),
        IRInstr(op=IROp.CONST, dest="b", imm=2),
        IRInstr(op=IROp.DIV, dest="q", src1="a", src2="b"),
    ])
    assert _last_const_imm(result) == 0xFFFF


def test_constant_fold_signed_modulo_keeps_dividend_sign():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="a", imm=-3),
        IRInstr(op=IROp.CONST, dest="b", imm=2),
        IRInstr(op=IROp.MOD, dest="r", src1="a", src2="b"),
    ])
    assert _last_const_imm(result) == 0xFFFF


def test_constant_fold_unsigned_division_uses_u16_values():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="a", imm=50000),
        IRInstr(op=IROp.CONST, dest="b", imm=2),
        IRInstr(op=IROp.UDIV, dest="q", src1="a", src2="b"),
    ])
    assert _last_const_imm(result) == 25000


def test_constant_fold_unsigned_modulo_uses_u16_values():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="a", imm=50001),
        IRInstr(op=IROp.CONST, dest="b", imm=2),
        IRInstr(op=IROp.UMOD, dest="r", src1="a", src2="b"),
    ])
    assert _last_const_imm(result) == 1


def test_constant_fold_signed_modulo_by_zero_matches_codegen_semantics():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="a", imm=7),
        IRInstr(op=IROp.CONST, dest="b", imm=0),
        IRInstr(op=IROp.MOD, dest="r", src1="a", src2="b"),
    ])
    assert _last_const_imm(result) == 0


def test_constant_fold_unsigned_modulo_by_zero_matches_codegen_semantics():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="a", imm=7),
        IRInstr(op=IROp.CONST, dest="b", imm=0),
        IRInstr(op=IROp.UMOD, dest="r", src1="a", src2="b"),
    ])
    assert _last_const_imm(result) == 0


def test_constant_fold_distinguishes_logical_and_arithmetic_shift():
    logical = constant_fold([
        IRInstr(op=IROp.CONST, dest="a", imm=-1),
        IRInstr(op=IROp.CONST, dest="b", imm=1),
        IRInstr(op=IROp.SHR, dest="r", src1="a", src2="b"),
    ])
    arithmetic = constant_fold([
        IRInstr(op=IROp.CONST, dest="a", imm=-1),
        IRInstr(op=IROp.CONST, dest="b", imm=1),
        IRInstr(op=IROp.ASR, dest="r", src1="a", src2="b"),
    ])
    assert _last_const_imm(logical) == 0x7FFF
    assert _last_const_imm(arithmetic) == 0xFFFF


def test_strength_reduce_does_not_rewrite_division_to_logical_shift():
    result = strength_reduce([
        IRInstr(op=IROp.CONST, dest="two", imm=2),
        IRInstr(op=IROp.DIV, dest="q", src1="x", src2="two"),
    ])
    assert any(instr.op == IROp.DIV for instr in result)
    assert not any(instr.op == IROp.SHR for instr in result)


def test_strength_reduce_forgets_constant_after_register_overwrite():
    result = strength_reduce([
        IRInstr(op=IROp.CONST, dest="x", imm=2),
        IRInstr(op=IROp.ADD, dest="x", src1="a", src2="b"),
        IRInstr(op=IROp.MUL, dest="out", src1="y", src2="x"),
    ])

    assert any(instr.op == IROp.MUL and instr.dest == "out" for instr in result)
    assert not any(instr.op == IROp.SHL and instr.dest == "out" for instr in result)


def test_strength_reduce_clears_constants_at_labels():
    result = strength_reduce([
        IRInstr(op=IROp.CONST, dest="two", imm=2),
        IRInstr(op=IROp.LABEL, label="join"),
        IRInstr(op=IROp.MUL, dest="out", src1="y", src2="two"),
    ])

    assert any(instr.op == IROp.MUL and instr.dest == "out" for instr in result)
    assert not any(instr.op == IROp.SHL and instr.dest == "out" for instr in result)


def test_dead_code_preserves_inline_asm_input_register_setup():
    result = eliminate_dead_code([
        IRInstr(op=IROp.LABEL, label="main"),
        IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest="addr", label="g"),
        IRInstr(op=IROp.LOAD_16, dest="value", src1="addr"),
        IRInstr(op=IROp.MOV, dest="R0", src1="value"),
        IRInstr(op=IROp.ASM_INLINE, asm_lines=["ADD R1, R0, V2"]),
        IRInstr(op=IROp.MOV, dest="out", src1="R1"),
        IRInstr(op=IROp.RET, src1="out"),
    ])

    assert any(instr.op == IROp.MOV and instr.dest == "R0" for instr in result)


def test_de1_comment_masking_preserves_strings_and_multiline_shape():
    lines = [
        'message = "literal // and /* markers */ plus # data"',
        "MOV R0, V1 /* begin",
        "R9 is comment text",
        "end */ ADD R1, R0, V2 // R8 is also comment text",
    ]

    masked = comment_free_lines(lines)

    assert masked[0] == lines[0]
    assert masked[1].rstrip().endswith("MOV R0, V1")
    assert not masked[2].strip()
    assert masked[3].rstrip().endswith("ADD R1, R0, V2")
    assert len(masked) == len(lines)
    assert all(len(actual) == len(original) for actual, original in zip(masked, lines))
    assert peephole_optimize(lines[:1]) == lines[:1]


def test_de1_comment_masking_resets_quotes_at_crlf_and_honors_escapes():
    source = (
        'broken = "unterminated\r\n'
        '// R9 is a comment on the next line\r\n'
        "escaped = '\\\\' // R8 is also a comment\r\n"
        'MOV R0, V1'
    )

    masked = mask_de1_comments(source)
    masked_lines = masked.splitlines()

    assert masked_lines[0] == 'broken = "unterminated'
    assert not masked_lines[1].strip()
    assert masked_lines[2].rstrip() == "escaped = '\\\\'"
    assert masked_lines[3] == "MOV R0, V1"
    assert len(masked) == len(source)


def test_inline_asm_register_scan_uses_de1_comments_not_hash_comments():
    assert _asm_read_regs("ADD R1, R0, R2 // R9") == {"R0", "R2"}
    assert _asm_read_regs("ADD R1, R0, R2 /* R8 */") == {"R0", "R2"}
    assert _asm_read_regs("ADD R1, R0, R2 # R9") == {"R0", "R2", "R9"}


def test_dead_code_register_liveness_ignores_multiline_comment_payload():
    result = eliminate_dead_code([
        IRInstr(op=IROp.CONST, dest="value", imm=7),
        IRInstr(op=IROp.MOV, dest="R9", src1="value"),
        IRInstr(
            op=IROp.ASM_INLINE,
            asm_lines=["/* R9 appears only", "inside the comment */ MOV R0, V0"],
        ),
        IRInstr(op=IROp.RET),
    ])

    assert not any(instr.op == IROp.MOV and instr.dest == "R9" for instr in result)


def test_peephole_skips_multiline_de1_comments_but_not_hash_lines():
    with_block_comment = peephole_optimize([
        "    BGE done",
        "    /* explanation",
        "       across lines */",
        "    MOV R0, V1",
        "done:",
    ])
    with_hash = peephole_optimize([
        "    BGE done",
        "    # legacy comment syntax is code to the optimizer",
        "    MOV R0, V1",
        "done:",
    ])

    assert any(line.strip() == "MOVLT R0, V1" for line in with_block_comment)
    assert any(line.lstrip().startswith("#") for line in with_hash)
    assert not any(line.strip() == "MOVLT R0, V1" for line in with_hash)


def test_peephole_preserves_hash_prefixed_shift_amounts_as_code():
    lines = [
        "    BGE done",
        "    LSL R0, R1, #5",
        "    ADD R2, R2, R3 LSR #V2",
        "done:",
    ]

    result = peephole_optimize(lines)

    assert any("#5" in line for line in result)
    assert any("#V2" in line for line in result)
    assert any(line.strip().startswith("LSLLT ") for line in result)


def test_constant_fold_forgets_physical_registers_across_inline_asm():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="five", imm=5),
        IRInstr(op=IROp.MOV, dest="R0", src1="five"),
        IRInstr(op=IROp.ASM_INLINE, asm_lines=["MOV R0, V9"]),
        IRInstr(op=IROp.MOV, dest="out", src1="R0"),
        IRInstr(op=IROp.ADD, dest="sum", src1="out", src2="five"),
    ])

    assert any(instr.op == IROp.ADD and instr.dest == "sum" for instr in result)
    assert not any(instr.op == IROp.CONST and instr.dest == "sum" for instr in result)


def test_constant_fold_forgets_physical_registers_across_call():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="five", imm=5),
        IRInstr(op=IROp.MOV, dest="R0", src1="five"),
        IRInstr(op=IROp.CALL, label="clobber", arg_count=0),
        IRInstr(op=IROp.MOV, dest="out", src1="R0"),
        IRInstr(op=IROp.ADD, dest="sum", src1="out", src2="five"),
    ])

    assert any(instr.op == IROp.ADD and instr.dest == "sum" for instr in result)
    assert not any(instr.op == IROp.CONST and instr.dest == "sum" for instr in result)


def test_strength_reduce_forgets_physical_registers_across_call():
    result = strength_reduce([
        IRInstr(op=IROp.CONST, dest="R0", imm=2),
        IRInstr(op=IROp.CALL, label="clobber", arg_count=0),
        IRInstr(op=IROp.MUL, dest="out", src1="value", src2="R0"),
    ])

    assert any(instr.op == IROp.MUL and instr.dest == "out" for instr in result)
    assert not any(instr.op == IROp.SHL and instr.dest == "out" for instr in result)


def test_escape_analysis_does_not_scalarise_across_inline_asm():
    instrs = [
        IRInstr(op=IROp.CONST, dest="size", imm=4),
        IRInstr(op=IROp.PARAM, src1="size", imm=0),
        IRInstr(op=IROp.CALL, dest="obj", label="__malloc", arg_count=1),
        IRInstr(op=IROp.MOV, dest="R0", src1="obj"),
        IRInstr(op=IROp.ASM_INLINE, asm_lines=["SAVEM R0, [sink]"]),
        IRInstr(op=IROp.PARAM, src1="obj", imm=0),
        IRInstr(op=IROp.CALL, label="__free", arg_count=1),
    ]

    result = escape_analyze(instrs)

    assert result == instrs


def test_escape_analysis_keeps_object_whose_field_address_enters_inline_asm():
    instrs = [
        IRInstr(op=IROp.CONST, dest="size", imm=4),
        IRInstr(op=IROp.PARAM, src1="size", imm=0),
        IRInstr(op=IROp.CALL, dest="obj", label="__malloc", arg_count=1),
        IRInstr(op=IROp.CONST, dest="offset", imm=2),
        IRInstr(op=IROp.ADD, dest="field", src1="obj", src2="offset"),
        IRInstr(op=IROp.CONST, dest="five", imm=5),
        IRInstr(op=IROp.STORE_16, src1="five", src2="field"),
        IRInstr(op=IROp.MOV, dest="R0", src1="field"),
        IRInstr(op=IROp.ASM_INLINE, asm_lines=["MOV R1, V42", "SAVEM R1, [R0]"]),
        IRInstr(op=IROp.LOAD_16, dest="value", src1="field"),
        IRInstr(op=IROp.RET, src1="value"),
    ]

    assert escape_analyze(instrs) == instrs


def test_escape_analysis_does_not_alias_a_field_through_an_inline_asm_output():
    instrs = [
        IRInstr(op=IROp.CONST, dest="size", imm=4),
        IRInstr(op=IROp.PARAM, src1="size", imm=0),
        IRInstr(op=IROp.CALL, dest="obj", label="__malloc", arg_count=1),
        IRInstr(op=IROp.CONST, dest="offset", imm=2),
        IRInstr(op=IROp.ADD, dest="field", src1="obj", src2="offset"),
        IRInstr(op=IROp.MOV, dest="pointer", src1="field"),
        IRInstr(op=IROp.CONST, dest="five", imm=5),
        IRInstr(op=IROp.STORE_16, src1="five", src2="pointer"),
        IRInstr(op=IROp.MOV, dest="R0", src1="field"),
        IRInstr(op=IROp.ASM_INLINE, asm_lines=["MOV R0, V64"]),
        IRInstr(op=IROp.MOV, dest="pointer", src1="R0"),
        IRInstr(op=IROp.LOAD_16, dest="value", src1="pointer"),
        IRInstr(op=IROp.RET, src1="value"),
    ]

    assert escape_analyze(instrs) == instrs


def test_escape_analysis_keeps_object_passed_to_remaining_vcall():
    instrs = [
        IRInstr(op=IROp.CONST, dest="size", imm=4),
        IRInstr(op=IROp.PARAM, src1="size", imm=0),
        IRInstr(op=IROp.CALL, dest="obj", label="__malloc", arg_count=1),
        IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest="vt", label="__vtable_Box"),
        IRInstr(op=IROp.STORE_16, src1="vt", src2="obj"),
        IRInstr(op=IROp.PARAM, src1="obj", imm=0),
        IRInstr(op=IROp.VCALL, dest="res", src1="obj", label="Value", imm=0, arg_count=1),
        IRInstr(op=IROp.PARAM, src1="obj", imm=0),
        IRInstr(op=IROp.CALL, label="__free", arg_count=1),
        IRInstr(op=IROp.RET, src1="res"),
    ]

    result = escape_analyze(instrs)

    assert result == instrs


def test_constant_fold_indexing_by_zero_is_the_base_address():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="zero", imm=0),
        IRInstr(op=IROp.PTR_ADD, dest="first", src1="base", src2="zero", type_size=2),
        IRInstr(op=IROp.CONST, dest="one", imm=1),
        IRInstr(op=IROp.PTR_ADD, dest="second", src1="base", src2="one", type_size=2),
    ])
    assert result[1] == IRInstr(op=IROp.MOV, dest="first", src1="base")
    assert result[3].op == IROp.PTR_ADD


def test_dead_code_keeps_argument_registers_read_by_an_inline_asm_call():
    # `BL` reads the argument registers; `BIC` is an ordinary three-operand instruction.
    assert _asm_read_regs("BL __free") == {"R0", "R1", "R2", "R3"}
    assert _asm_read_regs("BLEQ target") == {"R0", "R1", "R2", "R3"}
    assert _asm_read_regs("B done") == set()
    assert _asm_read_regs("BIC R1, R2, R3") == {"R2", "R3"}
    result = eliminate_dead_code([
        IRInstr(op=IROp.MOV, dest="R0", src1="pointer"),
        IRInstr(op=IROp.ASM_INLINE, asm_lines=["BL __free"]),
    ])
    assert result[0] == IRInstr(op=IROp.MOV, dest="R0", src1="pointer")


def test_dead_code_drops_an_assignment_overwritten_before_any_read():
    result = eliminate_dead_code([
        IRInstr(op=IROp.CONST, dest="value", imm=1),
        IRInstr(op=IROp.CONST, dest="value", imm=2),
        IRInstr(op=IROp.RET, src1="value"),
    ])
    assert result == [IRInstr(op=IROp.CONST, dest="value", imm=2), IRInstr(op=IROp.RET, src1="value")]
    # A label is a join point: another path may read the first value.
    joined = [
        IRInstr(op=IROp.CONST, dest="value", imm=1),
        IRInstr(op=IROp.LABEL, label="join"),
        IRInstr(op=IROp.CONST, dest="value", imm=2),
        IRInstr(op=IROp.RET, src1="value"),
    ]
    assert eliminate_dead_code(joined) == joined


def test_dead_code_drops_a_jump_to_the_next_label():
    result = eliminate_dead_code([
        IRInstr(op=IROp.BRANCH, label="next"),
        IRInstr(op=IROp.LABEL, label="next"),
        IRInstr(op=IROp.RET),
    ])
    assert [instr.op for instr in result] == [IROp.LABEL, IROp.RET]


def test_constant_fold_turns_a_copied_integer_into_an_immediate():
    result = constant_fold([
        IRInstr(op=IROp.CONST, dest="source", imm=5),
        IRInstr(op=IROp.MOV, dest="copy", src1="source"),
    ])
    assert result[1] == IRInstr(op=IROp.CONST, dest="copy", imm=5)
