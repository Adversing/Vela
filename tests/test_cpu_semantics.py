"""Numeric, ABI and control-flow regressions executed on the current CPU RTL."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from src.codegen.cpu_target import CONDITIONS
from tests.codegen_helpers import Compilation, compile_with_symbols
from tests.cpu_helpers import run_program


ROOT = Path(__file__).resolve().parents[1]


def _run(source: str, *opcodes: str) -> tuple[Compilation, dict[str, Any]]:
    assembly = compile_with_symbols(source, "cpu-semantics.vl", project_root=ROOT)
    emitted = {line.split()[0] for line in assembly.splitlines() if line.strip()}
    # Native predicated operations (for example MULNE in zero-safe modulo)
    # still exercise the operation; do not require an unpredicated spelling.
    for opcode in opcodes:
        assert any(opcode + suffix in emitted for suffix in {"", *CONDITIONS}), assembly
    snapshot = run_program(assembly, max_cycles=100_000, timeout=30)
    return assembly, snapshot


def _byte(snapshot: dict[str, Any], symbol: str) -> int:
    address = snapshot["labels"][symbol]
    memory = {cell["addr"]: cell["dec"] for cell in snapshot["memory"]}
    return memory[address]


def _word(snapshot: dict[str, Any], symbol: str) -> int:
    address = snapshot["labels"][symbol]
    memory = {cell["addr"]: cell["dec"] for cell in snapshot["memory"]}
    return memory[address] | memory[address + 1] << 8


@pytest.mark.parametrize(
    "kind, left, right, quotient, remainder",
    [
        ("I16", 7, 3, 2, 1),
        ("I16", -7, 3, -2, -1),
        ("I16", 7, -3, -2, 1),
        ("I16", -7, -3, 2, -1),
        ("I16", 0, 3, 0, 0),
        ("I16", 7, 0, 0, 0),
        ("I16", -7, 0, 0, 0),
        ("I16", -32768, 1, -32768, 0),
        ("I16", -32768, -1, -32768, 0),
        ("I16", 32767, -1, -32767, 0),
        ("I16", -32768, 32767, -1, -1),
        ("I16", 32767, -32768, 0, 32767),
        ("I16", -32768, 3, -10922, -2),
        ("I16", -32768, -3, 10922, -2),
        ("I16", -1, -32768, 0, -1),
        ("U16", 50001, 2, 25000, 1),
        ("U16", 65535, 1, 65535, 0),
        ("U16", 65535, 255, 257, 0),
        ("U16", 65535, 256, 255, 255),
        ("U16", 65535, 32768, 1, 32767),
        ("U16", 32768, 65535, 0, 32768),
        ("U16", 0, 65535, 0, 0),
        ("U16", 65535, 0, 0, 0),
        ("U16", 1, 65535, 0, 1),
    ],
)
def test_integer_division_and_modulo_execute(
    kind: str, left: int, right: int, quotient: int, remainder: int,
) -> None:
    # Loads from mutable globals keep both operations out of constant folding.
    assembly, snapshot = _run(f"""
        module numeric {{
            {kind} left = {left};
            {kind} right = {right};
            {kind} quotient = 0;
            {kind} remainder = 0;
            {kind} main() {{
                quotient = left / right;
                remainder = left % right;
                ret quotient;
            }}
        }}
    """, "DIV", "MUL", "SUB")
    assert snapshot["registers"]["R0"]["dec"] == (quotient & 0xFFFF), snapshot
    assert _word(snapshot, assembly.symbols.data("numeric::quotient")) == (quotient & 0xFFFF), snapshot
    assert _word(snapshot, assembly.symbols.data("numeric::remainder")) == (remainder & 0xFFFF), snapshot


@pytest.mark.parametrize(
    "value, signed, unsigned",
    [
        (127, 127, 127),
        (128, -128, 128),
        (255, -1, 255),
        (256, 0, 0),
        (511, -1, 255),
        (-1, -1, 255),
        (-128, -128, 128),
        (-129, 127, 127),
        (32767, -1, 255),
        (-32768, 0, 0),
    ],
)
def test_byte_narrowing_stores_and_signed_unsigned_reloads(
    value: int, signed: int, unsigned: int,
) -> None:
    assembly, snapshot = _run(f"""
        module bytes {{
            I16 input = {value};
            I8 signedByte = 0;
            U8 unsignedByte = 0;
            U16 widenedUnsigned = 0;
            I16 main() {{
                signedByte = Cast<I8>(input);
                unsignedByte = Cast<U8>(input);
                widenedUnsigned = Cast<U16>(unsignedByte);
                ret Cast<I16>(signedByte);
            }}
        }}
    """, "SAVE", "AND", "CMP")
    assert _byte(snapshot, assembly.symbols.data("bytes::signedByte")) == unsigned, snapshot
    assert _byte(snapshot, assembly.symbols.data("bytes::unsignedByte")) == unsigned, snapshot
    assert _word(snapshot, assembly.symbols.data("bytes::widenedUnsigned")) == unsigned, snapshot
    assert snapshot["registers"]["R0"]["dec"] == (signed & 0xFFFF), snapshot


@pytest.mark.parametrize(
    "kind, initial, update, expected",
    [("U8", 255, "++", 0), ("I8", 127, "++", -128),
     ("U8", 0, "--", 255), ("I8", -128, "--", 127)],
)
def test_byte_local_updates_wrap_before_return(
    kind: str, initial: int, update: str, expected: int,
) -> None:
    _assembly, snapshot = _run(f"""
        module bytes {{
            {kind} initial = {initial};
            I16 main() {{
                {kind} value = initial;
                value{update};
                ret Cast<I16>(value);
            }}
        }}
    """, "AND")
    assert snapshot["registers"]["R0"]["dec"] == (expected & 0xFFFF), snapshot


def test_byte_arithmetic_temporary_wraps_before_comparison() -> None:
    _assembly, snapshot = _run("""
        module bytes {
            U8 left = 255;
            U8 right = 1;
            I16 main() {
                if (left + right == 0) { ret 1; }
                ret 0;
            }
        }
    """, "ADD", "AND", "CMP")
    assert snapshot["registers"]["R0"]["dec"] == 1, snapshot


@pytest.mark.parametrize(
    "operator, opcode, left, right, payload",
    [("+", "FADD", 1.5, 2.0, 0x4300), ("-", "FSUB", 1.5, 2.0, 0xB800),
     ("*", "FMUL", 1.5, 2.0, 0x4200), ("/", "FDIV", 1.5, 2.0, 0x3A00),
     ("+", "FADD", -1.5, 2.0, 0x3800), ("-", "FSUB", -1.5, 2.0, 0xC300),
     ("*", "FMUL", -1.5, 2.0, 0xC200), ("/", "FDIV", -1.5, 2.0, 0xBA00)],
)
def test_binary16_native_arithmetic_payloads(
    operator: str, opcode: str, left: float, right: float, payload: int,
) -> None:
    _assembly, snapshot = _run(f"""
        module floats {{
            F16 left = {left};
            F16 right = {right};
            F16 main() {{ ret left {operator} right; }}
        }}
    """, opcode)
    assert snapshot["registers"]["R0"]["dec"] == payload, snapshot


@pytest.mark.parametrize("value, payload", [(1.5, 0xBE00), (-1.5, 0x3E00)])
def test_binary16_unary_negation_payloads(value: float, payload: int) -> None:
    _assembly, snapshot = _run(f"""
        module floats {{
            F16 value = {value};
            F16 main() {{ ret -value; }}
        }}
    """, "FSUB")
    assert snapshot["registers"]["R0"]["dec"] == payload, snapshot


@pytest.mark.parametrize("left, right, mask", [(-1.5, 2.0, 11), (2.0, -1.5, 56), (-1.5, -1.5, 22)])
def test_binary16_native_comparisons(left: float, right: float, mask: int) -> None:
    _assembly, snapshot = _run(f"""
        module floats {{
            F16 left = {left};
            F16 right = {right};
            I16 main() {{
                I16 result = 0;
                if (left < right) {{ result = result + 1; }}
                if (left <= right) {{ result = result + 2; }}
                if (left == right) {{ result = result + 4; }}
                if (left != right) {{ result = result + 8; }}
                if (left >= right) {{ result = result + 16; }}
                if (left > right) {{ result = result + 32; }}
                ret result;
            }}
        }}
    """, "FCMP")
    assert snapshot["registers"]["R0"]["dec"] == mask, snapshot


def test_stack_argument_swaps_and_values_live_across_nested_calls() -> None:
    assembly, snapshot = _run("""
        module stack {
            I16 x1 = 1; I16 x2 = 2; I16 x3 = 3;
            I16 x4 = 4; I16 x5 = 5; I16 x6 = 6;
            I16 firstOut = 0; I16 secondOut = 0;
            I16 weigh(I16 a, I16 b, I16 c, I16 d, I16 e, I16 f) {
                ASM() {
                    weighBody:
                    ADD R12, R12, V0
                }
                ret a * 2 + b * 3 + c * 5 + d * 7 + e * 11 + f * 13;
            }
            I16 relay(I16 a, I16 b, I16 c, I16 d, I16 e, I16 f) {
                ASM() {
                    relayBody:
                    ADD R12, R12, V0
                }
                I16 held = a * 17 + f * 19;
                I16 value = weigh(a, b, c, d, e, f);
                ret value + held + a + f;
            }
            I16 main() {
                I16 a = x1; I16 b = x2; I16 c = x3;
                I16 d = x4; I16 e = x5; I16 f = x6;
                I16 first = relay(f, e, d, c, b, a);
                I16 second = relay(a, b, c, d, e, f);
                firstOut = first;
                secondOut = second;
                ret first + second + a + b + c + d + e + f;
            }
        }
    """, "BL", "MOVM", "SAVEM")
    assert assembly.count(f"BL {assembly.symbols.function('stack::relay')}\n") == 2
    assert f"BL {assembly.symbols.function('stack::weigh')}\n" in assembly
    assert _word(snapshot, assembly.symbols.data("stack::firstOut")) == 231, snapshot
    assert _word(snapshot, assembly.symbols.data("stack::secondOut")) == 322, snapshot
    assert snapshot["registers"]["R0"]["dec"] == 574, snapshot


@pytest.mark.parametrize("nested_call", [False, True], ids=["entry-only", "nested-call"])
def test_stack_eight_mixed_width_arguments_survive_another_call(nested_call: bool) -> None:
    source = """
        module stack {
            I8 x1 = -1; U8 x2 = 255; I16 x3 = 300; U16 x4 = 50000;
            I8 x5 = -128; U8 x6 = 254; I16 x7 = -32768; U16 x8 = 65535;
            I16 keep(I16 value) {
                ASM([[in]] R0 = value; [[out]] R0 = value;) {
                    keepBody:
                    ADD R0, R0, V0
                }
                ret value;
            }
            I16 eight(I8 a, U8 b, I16 c, U16 d, I8 e, U8 f, I16 g, U16 h) {
                ASM() {
                    eightBody:
                    ADD R12, R12, V0
                }
                I16 marker = keep(77);
                if (a != -1) { ret 1; }
                if (b != 255) { ret 2; }
                if (c != 300) { ret 3; }
                if (d != 50000) { ret 4; }
                if (e != -128) { ret 5; }
                if (f != 254) { ret 6; }
                if (g != -32768) { ret 7; }
                if (h != 65535) { ret 8; }
                ret marker;
            }
            I16 main() { ret eight(x1, x2, x3, x4, x5, x6, x7, x8); }
        }
    """
    if not nested_call:
        # Keep the original failing nested-call fixture, and isolate the
        # argument-entry normalization that formerly corrupted c before it.
        source = source.replace("I16 marker = keep(77);", "I16 marker = 77;")
    assembly, snapshot = _run(source, "BL", "MOVM", "SAVEM")
    assert f"BL {assembly.symbols.function('stack::eight')}\n" in assembly
    keep_call = f"BL {assembly.symbols.function('stack::keep')}\n"
    assert (keep_call in assembly) is nested_call
    assert snapshot["registers"]["R0"]["dec"] == 77, snapshot


def test_stack_argument_rotation_through_recursive_calls() -> None:
    assembly, snapshot = _run("""
        module stack {
            I16 depth = 3;
            I16 rotate(I16 n, I16 a, I16 b, I16 c, I16 d, I16 e) {
                if (n == 0) { ret a + b * 10 + c * 100 + d * 1000 + e * 10000; }
                ret rotate(n - 1, e, a, b, c, d);
            }
            I16 main() { ret rotate(depth, 1, 2, 3, 4, 5); }
        }
    """, "BL", "MOVM", "SAVEM")
    assert assembly.count(f"BL {assembly.symbols.function('stack::rotate')}\n") == 2
    assert snapshot["registers"]["R0"]["dec"] == 21543, snapshot


@pytest.mark.parametrize(
    "operator, left, right, result, calls",
    [("&&", 0, 0, 0, 0), ("&&", 0, 3, 0, 0),
     ("&&", -7, 0, 0, 1), ("&&", -7, 3, 1, 1),
     ("||", 0, 0, 0, 1), ("||", 0, 3, 1, 1),
     ("||", -7, 0, 1, 0), ("||", -7, 3, 1, 0)],
)
def test_short_circuit_skips_or_executes_rhs_side_effects(
    operator: str, left: int, right: int, result: int, calls: int,
) -> None:
    assembly, snapshot = _run(f"""
        module control {{
            I16 left = {left}; I16 right = {right}; I16 calls = 0;
            I16 rhs() {{
                ASM() {{
                    rhsBody:
                    ADD R12, R12, V0
                }}
                calls = calls + 1;
                ret right;
            }}
            I16 main() {{
                if (left != 0 {operator} rhs() != 0) {{ ret 1; }}
                ret 0;
            }}
        }}
    """, "CMP", "BL")
    assert f"BL {assembly.symbols.function('control::rhs')}\n" in assembly
    assert snapshot["registers"]["R0"]["dec"] == result, snapshot
    assert _word(snapshot, assembly.symbols.data("control::calls")) == calls, snapshot


@pytest.mark.parametrize("gate, answer, trace", [(0, 1, 2), (1, 0, 12), (1, 1, 1)])
def test_short_circuit_nested_rhs_order(gate: int, answer: int, trace: int) -> None:
    assembly, snapshot = _run(f"""
        module control {{
            I16 gate = {gate}; I16 answer = {answer}; I16 trace = 0;
            I16 probe(I16 digit, I16 value) {{
                ASM() {{
                    probeBody:
                    ADD R12, R12, V0
                }}
                trace = trace * 10 + digit;
                ret value;
            }}
            I16 main() {{
                if ((gate != 0 && probe(1, answer) != 0) || probe(2, 1) != 0) {{ ret 1; }}
                ret 0;
            }}
        }}
    """, "CMP", "BL")
    assert assembly.count(f"BL {assembly.symbols.function('control::probe')}\n") == 2
    assert snapshot["registers"]["R0"]["dec"] == 1, snapshot
    assert _word(snapshot, assembly.symbols.data("control::trace")) == trace, snapshot
