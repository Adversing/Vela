"""The P1 compiler fixes, executed on the CPU.

`Init<Ptr<T>>` with the heap exhausted, a multi-dispatch argument of a copyable
class, objects that hold the address of a local, and frames above 4095 bytes.
"""
from __future__ import annotations

from pathlib import Path

import pytest

from src.errors import SemanticError
from tests.codegen_helpers import Compilation, compile_with_symbols
from tests.cpu_helpers import assemble_programs, run_program


ROOT = Path(__file__).resolve().parents[1]


def compile_program(source: str) -> Compilation:
    return compile_with_symbols(source, str(ROOT / "p1_fixes.vl"), project_root=ROOT)


def result(source: str, **limits) -> int:
    return run_program(compile_program(source), **limits)["registers"]["R0"]["dec"]


# §3.1: every Res passed to Init is destroyed once, by the allocations that succeed and by the one that fails.
HEAP_EXHAUSTED = """
module app {
    I16 freed = 0;
    class Res { I16 v; OnAlloc(I16 x) { v = x; } OnFree { freed = freed + 1; } }
    class Node { I16 v; OnAlloc(Res r) { v = r.v; } }
    I16 main() {
        I16 built = 0;
        while (Init<Ptr<Node>>(Init<Res>(5)) != null) { built++; }
        if (built < 100) { ret 0; }
        ret freed - built;
    }
}
"""


def test_init_of_a_pointer_returns_null_without_building_when_the_heap_is_exhausted():
    assembly = compile_program(HEAP_EXHAUSTED)
    image, _ = assemble_programs(assembly)[0]
    snapshot = run_program(assembly, max_cycles=5_000_000, timeout=120, mem_end=4)
    assert snapshot["registers"]["R0"]["dec"] == 1
    memory = {cell["addr"]: cell["dec"] for cell in snapshot["memory"]}
    # The failed allocation writes nothing at address 0: the image's first bytes are intact.
    assert bytes(memory[address] for address in range(4)) == image[:4]


# §3.2: each target receives its own copy of a copyable argument.
COPYABLE_MULTI_DISPATCH = """
module app {
    class Pt { I16 x; I16 y; OnAlloc(I16 a, I16 b) { x = a; y = b; } }
    class Acc {
        I16 sum;
        U0 Add(Pt p) { sum = sum + p.x * 10 + p.y; p.x = 0; }
    }
    I16 main() {
        Acc a = Init<Acc>();
        Acc b = Init<Acc>();
        {a, b}.Add(Init<Pt>(1, 2));
        ret a.sum * 100 + b.sum;
    }
}
"""


def test_multi_dispatch_gives_each_target_its_own_copy_of_a_copyable_argument():
    assert result(COPYABLE_MULTI_DISPATCH) == 1212


# §3.3: the caller would read the destroyed frame of Make.
LOCAL_ADDRESS_IN_RETURNED_OBJECT = """
module app {
    class Cell { I16 v; OnAlloc(I16 x) { v = x; } }
    class Holder { Ptr<Cell> p; }
    Holder Make(I16 depth) {
        if (depth > 0) { ret Make(depth - 1); }
        Cell x = Init<Cell>(5);
        Holder h = Init<Holder>();
        h.p = x.Pointer();
        ret h;
    }
    I16 Peek(Ptr<Cell> c) { ret c.v; }
    I16 Clobber(I16 depth) {
        if (depth > 0) { ret Clobber(depth - 1); }
        Cell y = Init<Cell>(99);
        Cell z = Init<Cell>(98);
        ret Peek(y.Pointer()) + Peek(z.Pointer());
    }
    I16 main() {
        Holder h = Make(1);
        Clobber(1);
        ret h.p.v;
    }
}
"""


def test_returning_an_object_that_holds_the_address_of_a_local_is_rejected():
    with pytest.raises(SemanticError) as caught:
        compile_program(LOCAL_ADDRESS_IN_RETURNED_OBJECT)
    assert caught.value.message == "returns the address of local 'x', which is destroyed when Make returns"
    assert caught.value.location is not None and caught.value.location.line == 10


# §3.3: by-value argument (5), copy into another local (5), heap address leaving the function (7).
ALLOWED_LOCAL_ADDRESS_OBJECTS = """
module app {
    class Cell { I16 v; OnAlloc(I16 x) { v = x; } }
    class Holder { Ptr<Cell> p; }
    I16 Read(Holder h) { ret h.p.v; }
    Holder FromHeap() {
        Holder h = Init<Holder>();
        h.p = Init<Ptr<Cell>>(7);
        ret h;
    }
    I16 main() {
        Cell x = Init<Cell>(5);
        Holder h = Init<Holder>();
        h.p = x.Pointer();
        Holder copy = h;
        I16 result = Read(h) * 100 + copy.p.v * 10;
        Holder heap = FromHeap();
        result = result + heap.p.v;
        Free(heap.p);
        ret result;
    }
}
"""


def test_an_object_holding_the_address_of_a_local_stays_usable_inside_the_function():
    assert result(ALLOWED_LOCAL_ADDRESS_OBJECTS) == 557


# §3.4: each statement autoboxes an argument into a frame slot of its own (4 bytes per call).
LARGE_FRAME_STATEMENT = "        s = s + Get(1);\n"


def large_frame_main(calls: int) -> str:
    return (
        "module app {\n"
        "    class Box { I16 v; OnAlloc(I16 x) { v = x; } }\n"
        "    I16 Get(Box b) { ret b.v; }\n"
        "    I16 main() {\n"
        "        I16 s = 0;\n"
        + LARGE_FRAME_STATEMENT * calls
        + "        ret s;\n"
        "    }\n"
        "}\n"
    )


def wide_frames(assembly: Compilation) -> list[int]:
    """The frame sizes the prologues reserve with a wide load."""
    lines = str(assembly).splitlines()
    return [int(line.split("=")[1]) for line, following in zip(lines, lines[1:])
            if line.startswith("    MOV R12, =") and following == "    SUB SP, SP, R12"]


@pytest.mark.parametrize(("calls", "frame"), [(1100, 4400), (2000, 8000)], ids=["4400_bytes", "8000_bytes"])
def test_the_large_frames_of_todo_p1_4_assemble(calls, frame):
    """The assembler rejected `SUB SP, SP, V4400`: the frame size was emitted as an immediate.

    These programs take about 72 bytes of code per call, more than the 65280 bytes the CPU loader
    accepts, so the tests below run frames of the same sizes built from a wide local and fewer calls.
    """
    assembly = compile_program(large_frame_main(calls))
    assert wide_frames(assembly) == [frame]
    image, _ = assemble_programs(assembly)[0]
    assert len(image) > 65280


def wide_class(fields: int) -> str:
    """A class of ``fields`` I16 fields after its vtable: 2 + 2 * fields bytes in the frame.

    A class itself stays below 4096 bytes: its vtable records its size as an immediate.
    """
    return "    class Wide { " + " ".join(f"I16 f{index};" for index in range(fields)) + " }\n"


def wide_frame_body(fields: int, calls: int) -> str:
    """Two wide locals first, then the autobox slots, whose offsets from R11 are above 4095."""
    return (
        "        Wide w = Init<Wide>();\n"
        "        Wide x = Init<Wide>();\n"
        "        I16 s = 0;\n"
        + LARGE_FRAME_STATEMENT * calls
        + f"        w.f{fields - 1} = s;\n"
        + f"        x.f0 = 1;\n"
        + f"        s = w.f{fields - 1} + w.f0 + x.f0 - 1;\n"
    )


def wide_frame_main(fields: int, calls: int) -> str:
    return (
        "module app {\n"
        "    class Box { I16 v; OnAlloc(I16 x) { v = x; } }\n"
        + wide_class(fields)
        + "    I16 Get(Box b) { ret b.v; }\n"
        "    I16 main() {\n"
        + wide_frame_body(fields, calls)
        + "        ret s;\n"
        "    }\n"
        "}\n"
    )


def wide_frame_callee(fields: int, calls: int) -> str:
    """The large frame in a function: main's own frame and SP must be intact after the call."""
    return (
        "module app {\n"
        "    class Box { I16 v; OnAlloc(I16 x) { v = x; } }\n"
        + wide_class(fields)
        + "    I16 Get(Box b) { ret b.v; }\n"
        "    I16 Sum() {\n"
        + wide_frame_body(fields, calls)
        + "        ret s;\n"
        "    }\n"
        "    I16 main() {\n"
        "        Box kept = Init<Box>(7);\n"
        "        I16 local = 3;\n"
        "        I16 total = Sum();\n"
        "        ret total * 10 + Get(kept) - local;\n"
        "    }\n"
        "}\n"
    )


def wide_frame_recursion(fields: int, calls: int) -> str:
    return (
        "module app {\n"
        "    class Box { I16 v; OnAlloc(I16 x) { v = x; } }\n"
        + wide_class(fields)
        + "    I16 Get(Box b) { ret b.v; }\n"
        "    I16 Deep(I16 depth) {\n"
        + wide_frame_body(fields, calls)
        + "        if (depth > 1) { s = s + Deep(depth - 1); }\n"
        "        ret s;\n"
        "    }\n"
        "    I16 main() {\n"
        "        ret Deep(3);\n"
        "    }\n"
        "}\n"
    )


@pytest.mark.parametrize(("fields", "calls", "frame"), [(1000, 100, 4400), (1750, 250, 8000)],
                         ids=["4400_bytes", "8000_bytes"])
def test_a_frame_above_4095_bytes_runs(fields, calls, frame):
    assembly = compile_program(wide_frame_main(fields, calls))
    assert len(wide_frames(assembly)) == 1 and wide_frames(assembly)[0] >= frame
    assert run_program(assembly, max_cycles=5_000_000, timeout=300)["registers"]["R0"]["dec"] == calls


def test_a_function_with_a_frame_above_4095_bytes_restores_the_callers_frame():
    assembly = compile_program(wide_frame_callee(1000, 100))
    assert len(wide_frames(assembly)) == 1
    assert run_program(assembly, max_cycles=5_000_000, timeout=300)["registers"]["R0"]["dec"] == 100 * 10 + 7 - 3


def test_a_recursive_function_with_a_frame_above_4095_bytes_runs_at_depth_3():
    assembly = compile_program(wide_frame_recursion(1000, 100))
    assert len(wide_frames(assembly)) == 1
    assert run_program(assembly, max_cycles=5_000_000, timeout=300)["registers"]["R0"]["dec"] == 3 * 100
