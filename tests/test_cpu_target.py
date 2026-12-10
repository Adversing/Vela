"""The single current target, checked against the unmodified public CPU APIs."""
from __future__ import annotations

import ast
import json
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from src.codegen.cpu_target import (
    CpuSymbols, bind_inline_asm, code_pointer, normalize_asm_line, strip_source_comments,
)
from src.main import compile_source
from src.codegen.asm_emitter import AsmEmitter
from src.errors import CodeGenError
from src.ir.instructions import IRInstr, IROp
from src.semantic.type_checker import TypeChecker
from src.optimizer.strength_reduction import strength_reduce
from src.optimizer.peephole import peephole_optimize
from tests.cpu_helpers import assemble_programs as _assemble, run_program


ROOT = Path(__file__).resolve().parents[1]
CPU_ROOT = ROOT.parent / "CPU"


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"])
def test_backend_removes_comments_without_joining_instructions(newline: str):
    lines = [
        "/*@docs # Source docs do not reach the CPU. */",
        "main:",
        "  /* outer /* not nested */ LSL R0, R1, #5 // comment #",
        "  /* MOV R9, V99",
        "  */ ADD R2, R3, R4 LSR # V2",
    ]
    result = strip_source_comments(newline.join(lines))
    instructions = [normalize_asm_line(line) for line in result.splitlines() if line.strip()]
    assert instructions == ["main:", "LSL R0, R1, V5", "ADD R2, R3, R4 LSR V2"]
    assert result.count(newline) == len(lines) - 1
    assert strip_source_comments(result) == result


@pytest.mark.parametrize("value", [
    "#", "# // /* */", "\\#", "\\\\#", '"#', "'#", "\n#\t\0", "\r\n#\t\0", "ν# vela",
])
def test_literal_hashes_remain_native_and_preserve_decoded_bytes(value: str):
    result = strip_source_comments(f"  message = {value!r} // explanatory #")
    literal = result.partition("=")[2].strip()
    assert ast.literal_eval(literal) == value
    assert "#" in result
    assert strip_source_comments(result) == result
    image, labels = _assemble(f"space:\n{result}\nmain:\n MOV R0,V0")[0]
    start = labels["message"]
    assert image[start:start + len(value.encode('utf-8'))] == value.encode('utf-8')


def test_hash_shift_spellings_compile_to_the_same_cpu_image():
    amounts = [
        "#5", "# 5", "#V5", "# V5", "#VB00101", "# VB0_101",
        "#+5", "# +5", "#V+5", "# V+5", "#VB+00101", "# VB+00101",
        "#1_0", "# 1_0", "#V1_0", "# V1_0", "#V +5", "#VB +00101",
    ]
    templates = [
        "LSL R0, R1, {}", "LSR R2, {}", "ASRNE R3, R4, {}",
        "ROR R5, R6, {}", "LSLS R0, R1, {}", "LSLLS R0, R1, {}",
        "LSLSEQ R0, R1, {}", "ADD R0, R1, R2 LSL {}",
        "ADD R0, R1, R2, LSR {}",
    ]
    original: list[str] = []
    canonical: list[str] = []
    for amount in amounts:
        digits = amount[1:].strip()
        if digits.startswith("VB"):
            value = int(digits[2:], 2)
        elif digits.startswith("V"):
            value = int(digits[1:])
        else:
            value = int(digits)
        for template in templates:
            original.append(template.format(amount))
            canonical.append(template.format(value))

    def compile_lines(lines: list[str]) -> str:
        body = "\n".join(lines)
        source = f"module sample {{ I16 main() {{ ASM() {{\n{body}\n}} ret 0; }} }}"
        return compile_source(source, project_root=ROOT)

    with_prefixes = compile_lines(original)
    without_prefixes = compile_lines(canonical)
    assert "#" not in with_prefixes
    prefixed_image, canonical_image = _assemble(with_prefixes, without_prefixes)
    assert prefixed_image == canonical_image


def test_source_comments_docblocks_and_literal_hashes_reach_original_cpu():
    source = r'''
        /*@docs
        # CPU compatibility
        This **Markdown** and $x^2$ stay in Vela documentation.
        */
        module sample {
            I16 main() {
                Ptr<U8> text = "# // /* */ \"\\";
                I16 result = 0;
                ASM([[in]] R0 = text; [[out]] R1 = result;) {
                    /* Inline comment */ MOV R1, [R0]
                    TEXT V0, V0, "# // /*", V255
                    MOV R2, '#'
                    LSL /* gap */ R2, R2, #5 // comment
                    ADD R1, R1, R2 LSR /* gap */ # V5
                }
                ret result;
            }
        }
    '''
    assembly = compile_source(source, project_root=ROOT)
    assert '"# // /*' in assembly
    assert "Markdown" not in assembly
    image, labels = _assemble(assembly)[0]
    assert b'# // /* */ "\\\0' in image
    assert b"# // /*\0" in image
    assert "_vela_f0" in labels


def test_emitted_string_preserves_crlf_embedded_nul_unicode_and_one_terminator():
    # Exercise the backend string pool directly: the source lexer does not
    # expose a named CR escape, and this migration must not add one.
    checker = TypeChecker()
    checker.string_labels["\r\n#\t\0ν"] = "__str_test"
    body = [IRInstr(op=IROp.LABEL, label="main"),
            IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest="%text", label="__str_test"),
            IRInstr(op=IROp.LOAD_8, dest="%value", src1="%text"),
            IRInstr(op=IROp.RET, src1="%value")]
    assembly = AsmEmitter(checker).emit({"main": body})
    image, _ = _assemble(assembly)[0]
    assert b"\r\n#\t\0\xce\xbd\0" in image
    assert run_program(assembly)["registers"]["R0"]["dec"] == 13


@pytest.mark.parametrize("example", [
    "hello.vl", "factorial.vl", "linked_list.vl", "polymorphism.vl", "boxed_values.vl",
    "holder.vl", "generics.vl",
])
def test_examples_assemble_without_cpu_changes(example: str):
    path = ROOT / "examples" / example
    assembly = compile_source(path.read_text(encoding="utf-8"), str(path))
    image, labels = _assemble(assembly)[0]
    assert image
    assert "_vela_f0" in labels


def test_single_target_has_no_legacy_backend_or_private_assembler_path():
    assert not (ROOT / "src/codegen/cpu_compat.py").exists()
    production = "\n".join(path.read_text(encoding="utf-8") for path in (ROOT / "src").rglob("*.py"))
    assert "render_cpu_assembly" not in production
    assert "cpu_compat" not in production
    assert "_assemble_program" not in production
    assert "include_space_main_label" not in production
    symbols = CpuSymbols()
    assert symbols.function("main") == "_vela_f0"
    assert symbols.entry() == "main"
    assert symbols.end() == "_vela_end"


def test_symbol_roles_are_distinct_even_for_identical_logical_names():
    symbols = CpuSymbols()
    names = ("R0", "V10", "Q30", "A99", "F1", "MAIN", "SPACE", "δ", "_vela_f0", "Case", "case")
    emitted = []
    for name in names:
        emitted.extend((symbols.function(name), symbols.data(name), symbols.runtime(name),
                        symbols.local("owner", name), symbols.inline_local("block", name)))
    assert len(set(emitted)) == len(emitted)
    assert all(re.fullmatch(r"_vela_[fdrli]\d+", symbol) for symbol in emitted)
    assert symbols.function("Case") != symbols.function("case")
    assert symbols.local("one", "exit") != symbols.local("two", "exit")
    assert symbols.function("_vela_f0") != symbols.function("main")


def test_all_valid_operand_lookalike_globals_keep_source_semantics_in_rtl():
    names = ("R0", "V10", "Q30", "A99", "F1", "MAIN", "SPACE", "δ", "_vela_f0", "Case", "case",
             "SP", "LR", "PC", "HEX", "LE", "NPU_OK")
    declarations = " ".join(f"I16 {name}={index};" for index, name in enumerate(names, 1))
    source = f"""module adversarial {{ {declarations}
        I16 main() {{
            I16 bound=0;
            ASM([[in]] R0=R0; [[out]] R1=bound;) {{ ADD R1,R0,V7 }}
            ret bound + {' + '.join(names[1:])};
        }}
    }}"""
    assembly = compile_source(source, project_root=ROOT)
    image, labels = _assemble(assembly)[0]
    assert all(not label.startswith("__") for label in labels)
    for index in range(len(names)):
        assert image[labels[f"_vela_d{index}"]:labels[f"_vela_d{index}"] + 2] == bytes((index + 1, 0))
    assert run_program(assembly)["registers"]["R0"]["dec"] == sum(range(1, len(names) + 1)) + 7


@pytest.mark.parametrize("name", ["R0", "V10", "Q30", "A99", "F1", "MAIN", "SPACE", "λ", "_vela_f0"])
def test_operand_lookalike_function_names_compile_and_execute(name):
    source = f"module t {{ I16 {name}() {{ ASM() {{ ADD R0,R0,V0 }} ret 42; }} I16 main() {{ ret {name}(); }} }}"
    assembly = compile_source(source, project_root=ROOT)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 42


def test_repeated_interleaved_concurrent_and_subprocess_compiles_are_deterministic():
    source = "module t{ I16 pick(I16 x){if(x>3){ret x*8;}ret x+1;} I16 main(){ret pick(5);} }"
    expected = compile_source(source, project_root=ROOT)
    for _ in range(3):
        compile_source("module other{I16 f(I16 x){if(x!=0){ret 7;}ret 8;}I16 main(){ret f(2);}}", project_root=ROOT)
        assert compile_source(source, project_root=ROOT) == expected
    with ThreadPoolExecutor(max_workers=3) as executor:
        assert list(executor.map(lambda _: compile_source(source, project_root=ROOT), range(6))) == [expected] * 6
    result = subprocess.run([sys.executable, "-B", "-c",
                             "import json,sys;from src.main import compile_source;print(json.dumps(compile_source(json.load(sys.stdin))))"],
                            input=json.dumps(source), cwd=ROOT, capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == expected


def test_inline_labels_are_hygienic_per_block_and_function():
    source = """module t {
        I16 left(){I16 n=0;ASM([[out]]R0=n;){B done\nMOV R0,V99\ndone:\nMOV R0,V10}ret n;}
        I16 right(){I16 n=0;ASM([[out]]R0=n;){B done\nMOV R0,V99\ndone:\nMOV R0,V20}ret n;}
        I16 main(){I16 a=0;I16 b=0;
            ASM([[out]]R0=a;){B done\ndone:\nMOV R0,V5}
            ASM([[out]]R0=b;){B done\ndone:\nMOV R0,V7}
            ret left()+right()+a+b;}
    }"""
    assembly = compile_source(source, project_root=ROOT)
    _, labels = _assemble(assembly)[0]
    assert len([name for name in labels if name.startswith("_vela_i")]) == 4
    assert run_program(assembly)["registers"]["R0"]["dec"] == 42


@pytest.mark.parametrize("jump", ["B finish", "MOV PC,finish", "MOV R15,finish", "CMP R0,R0\nMOVEQ PC,finish"])
def test_inline_direct_symbolic_jumps_and_cross_block_targets(jump):
    source = f"""module t {{I16 main(){{ I16 n=0;
        ASM(){{{jump}}}
        ASM([[out]]R0=n;){{ MOV R0,V99\nfinish:\nMOV R0,V42 }} ret n;}}}}"""
    assembly = compile_source(source, project_root=ROOT)
    assert not re.search(r"MOV(?:EQ)? (?:PC|R15), V\(", assembly)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 42


@pytest.mark.parametrize("destination", ["PC", "R15"])
def test_false_condition_symbolic_jump_falls_through(destination):
    source = f"""module t {{I16 main(){{ I16 result=0;
        ASM([[out]]R0=result;){{
            MOV R0,V0
            CMP R0,V1
            MOVEQ {destination},wrong
            MOVNE R0,V42
            B done
            wrong:
            MOV R0,V99
            done:
        }}ret result;}}}}"""
    assembly = compile_source(source, project_root=ROOT)
    assert "BEQ " in assembly
    assert run_program(assembly)["registers"]["R0"]["dec"] == 42


@pytest.mark.parametrize("equal", [False, True])
def test_predicated_wide_code_pointer_applies_condition_to_every_word(equal):
    symbols = CpuSymbols()
    target = symbols.function("target")
    lines = bind_inline_asm([
        "MOV R0,V0", "MOV R2,V37", f"CMP R0,V{0 if equal else 1}",
        "MOVEQ R2,target", "MOVEQ HEX,V42", "MOVNE HEX,V99",
    ], symbols, "test")
    assembly = "space:\npadding:4200\nmain:\n" + "\n".join(lines) + f"\n{target}:"
    _, labels = _assemble(assembly)[0]
    assert labels[target] > 4096
    assert all(line.strip().startswith(("MOVEQ", "LSLEQ", "ORREQ"))
               for line in lines[3:6])
    regs = run_program(assembly)["registers"]
    assert regs["R2"]["dec"] == (labels[target] if equal else 37)
    assert regs["HEX"]["dec"] == (42 if equal else 99)


def test_address_taken_function_and_cross_block_inline_label_stay_reachable():
    source = """module t {
        I16 target(){ASM(){MOV R0,V41}ret 41;}
        I16 main(){I16 result=0;
            ASM(){MOV R1,target\nBL target\nMOV R2,finish\nMOV PC,R2}
            ASM([[out]]R0=result;){MOV R0,V99\nfinish:\nADD R0,R0,V1}
            ret result;}
    }"""
    assembly = compile_source(source, project_root=ROOT)
    assert "MOV R1, V(_vela_f1 >> 4)" in assembly
    assert run_program(assembly)["registers"]["R0"]["dec"] == 42


def test_local_runtime_lookalike_does_not_pull_runtime_and_duplicate_or_ambiguous_labels_error():
    local = "module t{I16 main(){ASM(){B __malloc\n__malloc:\nMOV R0,V0}ret 0;}}"
    assembly = compile_source(local, project_root=ROOT)
    assert "_vela_r2:" not in assembly
    assert "_vela_d0" not in assembly
    _assemble(assembly)
    with pytest.raises(CodeGenError, match="duplicate inline ASM label"):
        compile_source("module t{I16 main(){ASM(){x:\nx:}ret 0;}}")
    with pytest.raises(CodeGenError, match="ambiguous nonlocal inline ASM label"):
        compile_source("module t{I16 main(){ASM(){B x}ASM(){x:}ASM(){x:}ret 0;}}")


@pytest.mark.parametrize(("source", "message"), [
    ("module t{U0 unused(){ASM(){B x}} I16 main(){ASM(){x:}ASM(){x:}ret 0;}}",
     "ambiguous nonlocal inline ASM label 'x'"),
    ("module t{I16 main(){ASM(){x:}ASM(){x:}ret 0;ASM(){B x}}}",
     "ambiguous nonlocal inline ASM label 'x'"),
    ("module t{I16 main(){ret 0;ASM(){x:\nx:}}}",
     "duplicate inline ASM label 'x' in one block"),
])
def test_inline_label_errors_do_not_depend_on_reachability(source, message):
    # Pruning and dead-code elimination drop these blocks before codegen binds labels.
    with pytest.raises(CodeGenError, match=re.escape(message)):
        compile_source(source, project_root=ROOT)


def test_unreachable_blocks_keep_valid_unique_and_local_labels():
    compile_source("module t{U0 unused(){ASM(){B x}} I16 main(){ASM(){x:}ret 0;}}", project_root=ROOT)
    compile_source("module t{I16 main(){ASM(){x:\nB x}ret 0;ASM(){x:\nB x}}}", project_root=ROOT)


def test_native_runtime_data_and_expression_references_bind_without_alias_definitions():
    source = """module t{I16 main(){I16 value=0;
        ASM([[out]]R0=value;){MOVM R0,[__heap_start]\nMOV R1,V(__heap_start + 0)}
        ret value;}}"""
    assembly = compile_source(source, project_root=ROOT)
    _, labels = _assemble(assembly)[0]
    assert run_program(assembly)["registers"]["R0"]["dec"] == labels["_vela_end"] + 4
    assert "__heap_start" not in assembly


@pytest.mark.parametrize("address", [4095, 4096])
def test_native_data_pointers_cross_operand2_boundary(address):
    assembly = f"space:\npadding: {address - 4}\nvalue=0011010000010010\nmain:\nMOV R0,=value\nMOVM R1,[R0]\nMOV R0,R1"
    image, labels = _assemble(assembly)[0]
    assert labels["value"] == address
    assert image[address:address + 2] == b"\x34\x12"
    assert run_program(assembly)["registers"]["R0"]["dec"] == 0x1234


@pytest.mark.parametrize("address", [4096, 65516])
def test_code_pointers_use_fixed_width_high12_low4_at_wide_targets(address):
    pointer = "\n".join(code_pointer("R0", "target"))
    assembly = f"space:\npadding:{address - 20}\nmain:\n{pointer}\nB finish\ntarget:\nMOV R1,V42\nfinish:"
    image, labels = _assemble(assembly)[0]
    assert labels["target"] == address
    assert labels["target"] - labels["main"] == 16
    assert len(image) == labels["finish"] + 4
    if address == 4096:
        assert run_program(assembly)["registers"]["R0"]["dec"] == address


@pytest.mark.parametrize("target, expression", [(65536, "target"), (65532, "(target + 4)")])
def test_code_and_heap_pointers_reject_16_bit_overflow(target, expression):
    pointer = "\n".join(code_pointer("R0", expression))
    assembly = f"space:\npadding:{target - 20}\nmain:\n{pointer}\nB target\ntarget:"
    with pytest.raises(AssertionError, match="4096|12-bit|Operand2"):
        _assemble(assembly)


def test_high_float_pool_heap_vtable_and_inherited_destructor_pointers_execute():
    source = f'''module t{{
        I16 destroyed=0;
        class Base{{OnFree{{destroyed=9;}}}}
        class Child:Base{{[[visible]]I16 value;OnAlloc(I16 n){{value=n;}}}}
        I16 main(){{Ptr<U8> padding="{'x' * 5000}";
            Ptr<Child> item=Init<Ptr<Child>>(n:37);
            F16 value=1.5;I16 bits=0;
            ASM([[in]]R0=value;[[out]]R1=bits;){{MOV R1,R0}}
            I16 answer=item.value;Free(item);
            if(bits==15872){{ret answer+destroyed;}}ret 99;
        }}
    }}'''
    assembly = compile_source(source, project_root=ROOT)
    image, labels = _assemble(assembly)[0]
    assert labels["main"] > 4096
    assert labels["_vela_f0"] > 4096
    assert len(image) == labels["_vela_end"] + 4
    assert image[-4:] == b"\0\0\0\0"
    assert run_program(assembly)["registers"]["R0"]["dec"] == 46


@pytest.mark.parametrize("spelling, expected", [
    ("LSLS LR,V1", "LSL HEX, LR, V1"),
    ("LSLSEQ R14,#1", "LSLEQ HEX, R14, V1"),
    ("LSLS PC,V1", "LSL LE, PC, V1"),
    ("LSLSLS R15,R1,#1", "LSLLS LE, R1, V1"),
    ("LSLLS R0,R1,#1", "LSLLS R0, R1, V1"),
])
def test_shift_suffixes_preserve_original_source_and_special_destination_bank(spelling, expected):
    assert normalize_asm_line(spelling) == expected
    assert _assemble("main:\n" + normalize_asm_line(spelling))[0][0] == _assemble("main:\n" + expected)[0][0]


def test_shift_s_suffix_preserves_flags_and_lr_hex_pc_le_semantics_on_rtl():
    lines = ["MOV LR,V7", "MOV HEX,V3", "MOV LE,V5", "MOV R0,V0", "CMP R0,R0",
             "LSLSEQ LR,#1", "LSLSEQ PC,#1", "MOVEQ R0,V42"]
    assembly = "main:\n" + "\n".join(bind_inline_asm(lines, CpuSymbols(), "test"))
    regs = run_program(assembly)["registers"]
    assert {name: regs[name]["dec"] for name in ("R0", "R14", "HEX", "LE")} == {
        "R0": 42, "R14": 7, "HEX": 14, "LE": 10,
    }


@pytest.mark.parametrize("amount", ["#-1", "#32", "#VB100000", "#+99"])
def test_out_of_range_source_shifts_raise_vela_error(amount):
    with pytest.raises(CodeGenError, match="outside 0..31"):
        compile_source(f"module t{{I16 main(){{ASM(){{LSL R0,R1,{amount}}}ret 0;}}}}")


@pytest.mark.parametrize("operation", [IROp.SHL, IROp.SHR, IROp.ASR])
@pytest.mark.parametrize("amount", [0, 1, 15, 16, 31, 32, 65535])
def test_variable_ir_shifts_are_bounded_native_and_preserve_flags(operation, amount):
    body = [IRInstr(op=IROp.LABEL, label="main"),
            IRInstr(op=IROp.CONST, dest="%value", imm=0x8001),
            IRInstr(op=IROp.CONST, dest="%count", imm=amount),
            IRInstr(op=IROp.ASM_INLINE, asm_lines=["CMP R9,R9"]),
            IRInstr(op=operation, dest="%answer", src1="%value", src2="%count"),
            IRInstr(op=IROp.ASM_INLINE, asm_lines=["MOVEQ HEX,V42", "MOVNE HEX,V99"]),
            IRInstr(op=IROp.RET, src1="%answer")]
    assembly = AsmEmitter(TypeChecker()).emit({"main": body})
    assert not re.search(r"(?:LSL|LSR|ASR) R\d+, R\d+, R\d+", assembly)
    if operation == IROp.SHL:
        expected = (0x8001 << amount) & 0xFFFF if amount < 16 else 0
    elif operation == IROp.SHR:
        expected = 0x8001 >> amount
    else:
        expected = (-32767 >> amount) & 0xFFFF
    regs = run_program(assembly, max_cycles=10000)["registers"]
    assert regs["R0"]["dec"] == expected
    assert regs["HEX"]["dec"] == 42


def test_strength_reduced_nonconstant_multiply_is_native_without_peephole_luck():
    body = [IRInstr(op=IROp.LABEL, label="main"),
            IRInstr(op=IROp.ASM_INLINE, asm_lines=["MOV R0,V7"]),
            IRInstr(op=IROp.CONST, dest="%power", imm=8),
            IRInstr(op=IROp.MUL, dest="%answer", src1="R0", src2="%power"),
            IRInstr(op=IROp.RET, src1="%answer")]
    reduced = strength_reduce(body)
    shift = next(instr for instr in reduced if instr.op == IROp.SHL)
    assert shift.imm == 3 and shift.src2 is None
    assert not any("__sr_" in str(instr) for instr in reduced)
    assembly = AsmEmitter(TypeChecker()).emit({"main": reduced})
    assert run_program(assembly)["registers"]["R0"]["dec"] == 56


def test_peephole_uses_owned_labels_and_ignores_symbol_looking_literals():
    lines = ["space:", ' text = "orphan"', "main:", " B done", "owned:",
             ' TEXT V0,V0,"orphan",V255', "orphan:", "user_label:", "done:", " MOV R0,V42"]
    output = peephole_optimize(lines, generated_labels={"owned", "orphan", "done"}, protected_labels={"main", "done"})
    assert "owned:" not in output and "orphan:" not in output
    assert "user_label:" in output and "done:" in output and "main:" in output


@pytest.mark.parametrize("comparison,expected", [(0, 5), (1, 9)])
def test_peephole_keeps_register_live_on_both_conditional_branch_paths(comparison, expected):
    source = f"""module t{{I16 main(){{I16 value=0;
        ASM([[out]]R0=value;){{
            MOV R0,V0
            MOV R1,V5
            ADD R2,R0,R1
            CMP R0,V{comparison}
            BEQ chosen
            MOV R1,V9
            chosen:
            MOV R0,R1
        }}ret value;}}}}"""
    assembly = compile_source(source, project_root=ROOT)
    assert run_program(assembly)["registers"]["R0"]["dec"] == expected


@pytest.mark.parametrize("transfer", ["BL target", "BNE target", "MOV PC,R3", "MOVNE R15,R3"])
def test_peephole_does_not_infer_register_death_past_control_transfer(transfer):
    lines = ["main:", "    MOV R1, V5", "    ADD R2, R0, R1",
             f"    {transfer}", "    MOV R1, V9", "target:", "    MOV R0, R1"]
    output = peephole_optimize(lines)
    assert "    MOV R1, V5" in output


@pytest.mark.parametrize("operation", ["MAX", "MIN"])
@pytest.mark.parametrize("left,right,condition,inverse", [
    (5, 9, "LT", "GE"), (9, 5, "GT", "LE"), (5, 5, "EQ", "NE"),
])
def test_minmax_peephole_preserves_comparison_flags(operation, left, right, condition, inverse):
    first, second = ("R1", "R2") if operation == "MAX" else ("R2", "R1")
    source = f"""module t{{I16 main(){{I16 value=0;
        ASM([[out]]R0=value;){{
            MOV R0,V0
            CMP R0,V{1 if left == right else 0}
            MOV R1,V{left}
            MOV R2,V{right}
            ADD R4,R4,V0
            CMP R1,R2
            MOVGT R3,{first}
            MOVLE R3,{second}
            MOV{condition} R0,V42
            MOV{inverse} R0,V99
            ADD R0,R0,R3
        }}ret value;}}}}"""
    assembly = compile_source(source, project_root=ROOT)
    assert f"{operation} R3, R1, R2" in assembly
    selected = max(left, right) if operation == "MAX" else min(left, right)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 42 + selected


def test_compact_source_shift_retains_implicit_input_through_dead_code():
    assembly = compile_source("""module t{I16 main(){I16 input=7;I16 output=0;
        ASM([[in]]R0=input;[[out]]R0=output;){LSLS R0,#1}ret output;}}""")
    assert run_program(assembly)["registers"]["R0"]["dec"] == 14


def test_wide_named_inline_load_store_preserves_scratch_and_condition():
    globals_ = "".join(f"I16 padding{index}=0;" for index in range(2100))
    source = f"""module t{{{globals_} I16 value=4660;
        I16 main(){{I16 result=0;
            ASM([[out]]R0=result;){{
                MOV R12,V37
                MOV R10,V17
                CMP R10,R10
                SAVEMEQ R12,[value]
                SAVEMNE R10,[value]
                MOVM R0,[value]
                ADDEQ R0,R0,R10
            }}ret result;}}
    }}"""
    assembly = compile_source(source, project_root=ROOT)
    _, labels = _assemble(assembly)[0]
    assert labels["_vela_d2100"] > 4096
    assert run_program(assembly)["registers"]["R0"]["dec"] == 54


def test_wide_named_store_of_sp_observes_original_stack_pointer():
    symbols = CpuSymbols()
    value = symbols.data("value")
    lines = bind_inline_asm(["MOV R3,SP", "SAVEM SP,[value]", "MOVM R0,[value]", "SUB R0,R0,R3"], symbols, "test")
    assembly = f"space:\npadding:4200\n{value}:2\nmain:\n" + "\n".join(lines)
    assert run_program(assembly)["registers"]["R0"]["dec"] == 0


def test_symbolic_display_code_pointers_preserve_lr_and_gp_scratch():
    symbols = CpuSymbols()
    target = symbols.function("target")
    lines = bind_inline_asm(["MOV LR,V7", "MOV R12,V123", "MOV HEX,target", "MOV LE,target"], symbols, "test")
    assembly = "main:\n" + "\n".join(lines) + f"\n{target}:"
    _, labels = _assemble(assembly)[0]
    regs = run_program(assembly)["registers"]
    assert regs["HEX"]["dec"] == labels[target]
    assert regs["LE"]["dec"] == labels[target]
    assert regs["R14"]["dec"] == 7
    assert regs["R12"]["dec"] == 123
