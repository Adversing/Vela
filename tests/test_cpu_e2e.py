from __future__ import annotations

import csv
import io
import os
import re
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from src.codegen.cpu_target import CpuSymbols
from src.main import compile_source
from tests import cpu_helpers
from tests.cpu_helpers import assemble_programs, run_program


ROOT = Path(__file__).resolve().parents[1]


def _run_on_cpu(source: str, tmp_path: Path) -> dict[str, Any]:
    asm = compile_source(source, str(tmp_path / "program.vl"), project_root=ROOT)
    return run_program(asm)


@pytest.mark.parametrize(
    "example, expected",
    [
        ("hello.vl", 42),
        ("factorial.vl", 120),
        ("linked_list.vl", 30),
        ("polymorphism.vl", 0),
        ("boxed_values.vl", 143),
        ("generics.vl", 39),
    ],
)
def test_examples_run_with_cpu_runner(example: str, expected: int, tmp_path: Path) -> None:
    source = (ROOT / "examples" / example).read_text(encoding="utf-8")
    asm = compile_source(source, str(tmp_path / "program.vl"), project_root=ROOT)
    snapshot = run_program(asm)
    assert snapshot["registers"]["R0"]["dec"] == expected, snapshot
    if example == "polymorphism.vl":
        # This example prints its F16 area sum and explicitly returns zero.
        # Resolve the mailbox from the emitted runtime, not private data IDs.
        syscall = CpuSymbols().runtime("__syscall")
        mailbox = re.search(
            rf"^{re.escape(syscall)}:\n"
            r"\s+MOV R12, =(\w+)\n\s+SAVEM R0, \[R12\]\n"
            r"\s+MOV R12, =(\w+)\n\s+SAVEM R1, \[R12\]",
            asm,
            re.MULTILINE,
        )
        assert mailbox is not None, asm
        memory = {cell["addr"]: cell["dec"] for cell in snapshot["memory"]}
        param, syscall_id = (snapshot["labels"][name] for name in mailbox.groups())
        # binary16(25 * binary16(3.14)) + 16 = 94.5 = 0x55E8.
        assert (memory[param] | memory[param + 1] << 8) == 0x55E8, snapshot
        assert (memory[syscall_id] | memory[syscall_id + 1] << 8) == 1, snapshot


@pytest.mark.parametrize(
    "source, expected",
    [
        (
            """
            module test {
                import stdlib::types::array::{Array, Sum};
                I16 main() {
                    Array<I16> a = Init<Array<I16>>(cap: 4);
                    a.Push(11);
                    a.Push(22);
                    ret Sum(a.Reference());
                }
            }
            """,
            33,
        ),
        (
            """
            module test {
                import stdlib::types::string::{String};
                I16 main() {
                    String s = Init<String>(value: "AZ");
                    U8 result = s.CharAt(1);
                    ret result;
                }
            }
            """,
            90,
        ),
        (
            """
            module test {
                import stdlib::types::matrix::{Matrix};
                I16 main() {
                    Matrix m = Init<Matrix>(r: 2, c: 2);
                    m.Set(0, 0, 5);
                    m.Set(1, 1, 7);
                    ret m.Trace();
                }
            }
            """,
            12,
        ),
        (
            """
            module test {
                I16 destroyed = 0;
                class Foo {
                    OnAlloc() {}
                    OnFree { destroyed = 9; }
                }
                I16 main() {
                    Ptr<Foo> f = Init<Ptr<Foo>>();
                    Free(f);
                    ret destroyed;
                }
            }
            """,
            9,
        ),
        (
            """
            module test {
                class Foo {
                    I16 value;
                    OnAlloc(I16 v) { value = v; }
                }
                I16 main() {
                    Ptr<Foo> a = Init<Ptr<Foo>>(v: 11);
                    I16 pa = Cast<I16>(a);
                    Free(a);
                    Ptr<Foo> b = Init<Ptr<Foo>>(v: 22);
                    I16 pb = Cast<I16>(b);
                    Free(b);
                    if (pa == pb) { ret 1; }
                    ret 0;
                }
            }
            """,
            1,
        ),
        (
            """
            module test {
                I16 destroyed = 0;
                class Foo {
                    OnAlloc() {}
                    OnFree { destroyed = 9; }
                }
                I16 main() {
                    Ptr<Foo> a = Init<Ptr<Foo>>();
                    I16 pa = Cast<I16>(a);
                    Free(a);
                    Ptr<Foo> b = Init<Ptr<Foo>>();
                    I16 pb = Cast<I16>(b);
                    Free(b);
                    if (destroyed == 9) {
                        if (pa == pb) { ret 1; }
                    }
                    ret 0;
                }
            }
            """,
            1,
        ),
        (
            """
            module test {
                I16 combine(I16 a, I16 b, I16 c, I16 d) {
                    ret a * 1000 + b * 100 + c * 10 + d;
                }
                I16 main() {
                    I16 a = 1; I16 b = 2; I16 c = 3; I16 d = 4;
                    ret combine(d, c, b, a);
                }
            }
            """,
            4321,
        ),
        (
            """
            module test {
                I16 main() {
                    Ptr<U8> a = Malloc(100);
                    Ptr<U8> b = Malloc(100);
                    Ptr<U8> c = Malloc(100);
                    Free(a);
                    Free(b);
                    Ptr<U8> d = Malloc(180);
                    I16 pa = Cast<I16>(a);
                    I16 pd = Cast<I16>(d);
                    Free(c);
                    Free(d);
                    if (pa == pd) { ret 1; }
                    ret 0;
                }
            }
            """,
            1,
        ),
    ],
)
def test_feature_programs_run_with_cpu_runner(source: str, expected: int, tmp_path: Path) -> None:
    snapshot = _run_on_cpu(source, tmp_path)
    assert snapshot["registers"]["R0"]["dec"] == expected, snapshot


def test_inline_asm_write_through_a_field_pointer_reaches_the_object(tmp_path: Path) -> None:
    # The field address bound to R0 makes the object escape: it is not split into scalars.
    snapshot = _run_on_cpu("""
        module app {
            class Box { I16 a; OnAlloc(I16 x) { a = x; } }
            I16 main() {
                Ptr<Box> p = Init<Ptr<Box>>(x: 5);
                Ptr<I16> q = &p.a;
                ASM(
                    [[in]] R0 = q;
                ) {
                    MOV R1, V42
                    SAVEM R1, [R0]
                }
                I16 r = p.a;
                Free(p);
                ret r;
            }
        }
    """, tmp_path)
    assert snapshot["registers"]["R0"]["dec"] == 42, snapshot


def test_inherited_virtual_methods_run_with_cpu_runner(tmp_path: Path) -> None:
    source = """
        module test {
            class Base {
                OnAlloc() {}
                I16 Score() { ret 40; }
            }
            class Child : Base {
                OnAlloc() {}
                I16 Score() { ret 51; }
            }
            I16 readScore(Ptr<Base> item) {
                ASM() {
                    keep:
                    ADD R12, R12, V0
                }
                ret item.Score();
            }
            I16 main() {
                Ptr<Base> base = Init<Ptr<Base>>();
                Ptr<Child> child = Init<Ptr<Child>>();
                I16 baseScore = readScore(base);
                I16 childScore = readScore(Cast<Ptr<Base>>(child));
                I16 result = baseScore + childScore;
                Free(base);
                Free(child);
                if (baseScore != 40) { ret 1; }
                if (childScore != 51) { ret 2; }
                ret result;
            }
        }
    """
    asm = compile_source(source, str(tmp_path / "virtual.vl"), project_root=ROOT)
    # The labelled ASM no-op keeps readScore out of the inliner, so its unknown receiver
    # must use the vtable. A constant/direct-call-only result is insufficient.
    dispatch = CpuSymbols().runtime("__vdispatch")
    assert re.search(rf"\bBL {re.escape(dispatch)}\b", asm), asm
    assert f"{dispatch}:\n    MOV PC, R12" in asm, asm
    snapshot = run_program(asm)
    assert snapshot["registers"]["R0"]["dec"] == 91, snapshot


def test_public_cpu_assembler_batches_programs_and_preserves_data() -> None:
    first, second = assemble_programs(
        'space:\ntext = "# // literal"\nmain:\nMOV R0, "#"',
        "main:\nMOV R0, V42",
    )
    image, symbols = first
    assert image[symbols["text"]:symbols["text"] + 12] == b"# // literal"
    assert second[1] == {"main": 4}
    assert len(second[0]) == 12
    assert first[0] != second[0]


@pytest.mark.parametrize("helper", [assemble_programs, run_program])
def test_public_cpu_helpers_report_real_assembly_errors(helper: Callable[[str], object]) -> None:
    with pytest.raises(AssertionError, match="Invalid operation.*NOT_AN_OPCODE"):
        helper("main:\nMOV R0, V42\nNOT_AN_OPCODE R0, V1")


@pytest.mark.parametrize(
    "script, message, expected_stdout, expected_stderr",
    [
        (
            'import sys; print("partial output"); '
            'print("failure detail", file=sys.stderr); sys.exit(7)',
            r"failed \(exit 7\)", "partial output", "failure detail",
        ),
        (
            'import sys; print("{}"); print("unexpected warning", file=sys.stderr)',
            "unexpected stderr", "{}", "unexpected warning",
        ),
        ('print("not JSON")', "valid JSON", "not JSON", ""),
    ],
)
def test_public_cpu_helper_preserves_subprocess_diagnostics(
    script: str, message: str, expected_stdout: str, expected_stderr: str,
) -> None:
    with pytest.raises(AssertionError, match=message) as failure:
        cpu_helpers._call_cpu(script, {}, require_icarus=False, timeout=5)
    diagnostic = str(failure.value)
    assert f"CPU stdout:\n{expected_stdout}" in diagnostic
    assert f"CPU stderr:\n{expected_stderr}" in diagnostic


def test_public_cpu_rtl_helper_reports_cycle_limit() -> None:
    with pytest.raises(AssertionError, match="(?i)(max_cycles|cycle limit)"):
        run_program("main:\nB main", max_cycles=32)


def test_public_cpu_rtl_helper_reports_wall_timeout() -> None:
    with pytest.raises(AssertionError, match="timed out.*process tree stopped"):
        run_program("main:\nB main", max_cycles=1_000_000_000, timeout=0.25)


def test_public_cpu_helper_timeout_stops_descendants() -> None:
    script = """
import subprocess
import sys
import time

child = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(60)"],
                         creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
print("DESCENDANT_PID=" + str(child.pid), flush=True)
time.sleep(60)
"""
    with pytest.raises(AssertionError, match="timed out.*process tree stopped") as failure:
        cpu_helpers._call_cpu(script, {}, require_icarus=False, timeout=1)
    match = re.search(r"DESCENDANT_PID=(\d+)", str(failure.value))
    assert match is not None, "timeout probe did not reach descendant creation"
    pid = match.group(1)
    if os.name == "nt":
        result = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
            capture_output=True, text=True, timeout=5, check=True,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        rows = list(csv.reader(io.StringIO(result.stdout)))
        assert not any(len(row) > 1 and row[1] == pid for row in rows), result.stdout
    else:
        result = subprocess.run(
            ["ps", "-p", pid, "-o", "stat="],
            capture_output=True, text=True, timeout=5,
        )
        assert result.returncode in (0, 1), result.stderr
        assert not result.stdout.strip() or result.stdout.strip().startswith("Z"), result.stdout
