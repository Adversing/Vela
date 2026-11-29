from __future__ import annotations

import re

from src.ir.instructions import IROp, IRInstr

INLINE_THRESHOLD = 32
SINGLE_USE_INLINE_THRESHOLD = 70

_RUNTIME_FUNCTIONS = frozenset({
    "__malloc",
    "__free",
    "__syscall",
    "__vdispatch",
})


def inline_functions(
    instrs: list[IRInstr],
    all_funcs: dict[str, list[IRInstr]],
    *,
    max_rounds: int = 3,
) -> list[IRInstr]:
    """Inline eligible function calls in instrs.

    all_funcs maps mangled function names to their instruction lists.
    Performs up to max_rounds of inlining to handle nested small calls.

    Returns a new instruction list.
    """
    eligible = _compute_eligible(all_funcs, instrs)
    names = _InlineNames(instrs)
    multi_round_eligible = {
        name for name in eligible if len(all_funcs[name]) <= INLINE_THRESHOLD
    }
    result = instrs
    for round_index in range(max_rounds):
        # A large call known to be single-use in the original snapshot may
        # be cloned when a small caller is inlined.  Admit the extended size
        # band only before any such cloning can occur.
        round_eligible = eligible if round_index == 0 else multi_round_eligible
        new_result, changed = _inline_one_pass(
            result,
            all_funcs,
            round_eligible,
            names,
        )
        if not changed:
            break  # fixpoint
        result = new_result
    return result


class _InlineNames:
    """Invocation-local IDs, reserved against pre-existing virtual/local names."""

    def __init__(self, instrs: list[IRInstr]) -> None:
        self.uid = 0
        self.reserved: set[int] = set()
        for instr in instrs:
            for name in (instr.dest, instr.src1, instr.src2, instr.label):
                if name and (match := re.match(r"__inl(\d+)_", name)):
                    self.reserved.add(int(match.group(1)))

    def next(self) -> int:
        self.uid += 1
        while self.uid in self.reserved:
            self.uid += 1
        return self.uid


def _inline_one_pass(
    instrs: list[IRInstr],
    all_funcs: dict[str, list[IRInstr]],
    eligible: set[str],
    names: _InlineNames,
) -> tuple[list[IRInstr], bool]:
    """One pass of inlining over instrs."""
    result: list[IRInstr] = []
    changed = False
    # PARAM nodes are pseudo-instructions and are not always contiguous:
    # argument expressions can emit CONST/LOAD/etc. between PARAMs.  Keep
    # the whole call setup window so an inlined call can drop the PARAMs
    # while preserving those real instructions in order.
    param_buffer: list[IRInstr] = []
    setup_window: list[IRInstr] = []

    i = 0
    while i < len(instrs):
        instr = instrs[i]

        # collect PARAMs
        if instr.op == IROp.PARAM:
            param_buffer.append(instr)
            setup_window.append(instr)
            i += 1
            continue

        # let's check if this CALL is inlineable
        if (instr.op == IROp.CALL
                and instr.label
                and instr.label in eligible
                and instr.label != "__malloc"
                and instr.label != "__free"):

            callee_body = all_funcs[instr.label]
            inlined = _do_inline(
                callee_body,
                param_buffer,
                instr.dest,
                instr.arg_count,
                names,
            )
            if inlined is not None:
                result.extend(i for i in setup_window if i.op != IROp.PARAM)
                result.extend(inlined)
                param_buffer = []
                setup_window = []
                changed = True
                i += 1
                continue

        # A CALL consumes the pending setup.  If it was not inlined, keep
        # the original PARAMs and setup instructions for the emitter.
        if instr.op in (IROp.CALL, IROp.VCALL):
            result.extend(setup_window)
            setup_window = []
            param_buffer = []
            result.append(instr)
            i += 1
            continue

        if param_buffer:
            setup_window.append(instr)
            i += 1
            continue

        result.append(instr)
        i += 1

    # flush any trailing PARAMs (shouldn't happen in well-formed IR)
    result.extend(setup_window)
    return result, changed


def _do_inline(
    callee_body: list[IRInstr],
    params: list[IRInstr],
    call_dest: str | None,
    arg_count: int,
    names: _InlineNames,
) -> list[IRInstr] | None:
    """Inline callee_body at the call site.

    Returns the inlined instructions, or None if inlining is not possible.
    """
    uid = names.next()
    prefix = f"__inl{uid}_"
    end_label = f"{prefix}end"
    # a shared register that every return path writes to, ensuring that
    # regardless of which branch reaches the end label the return value
    # is in a single, predictable register.
    ret_collector = f"{prefix}retval"

    # build the argument map: __argN -> actual register from PARAM instrs.
    arg_map: dict[str, str] = {}
    for p in params:
        if p.imm is not None and isinstance(p.imm, int) and p.src1:
            arg_map[f"__arg{p.imm}"] = p.src1
    if any(f"__arg{i}" not in arg_map for i in range(arg_count)):
        return None

    # clone and rename the callee body.
    # skip the leading LABEL instruction (the function entry label).
    body = callee_body
    if body and body[0].op == IROp.LABEL:
        body = body[1:]

    inlined: list[IRInstr] = []
    has_ret_value = False
    for orig in body:
        new = _clone_instr(orig)

        # rename registers to avoid conflicts with the caller
        new.dest = _rename_reg(new.dest, prefix, arg_map)
        new.src1 = _rename_reg(new.src1, prefix, arg_map)
        new.src2 = _rename_reg(new.src2, prefix, arg_map)
        # Labels on address loads and calls are global symbol identities,
        # regardless of spelling. Only local control-flow labels are renamed.
        if new.op not in (IROp.LOAD_GLOBAL_ADDR, IROp.CALL, IROp.VCALL):
            new.label = _rename_label(new.label, prefix)

        # handle returns: collect the return value (if any) into the
        # shared collector register, then branch to the end label.
        if new.op == IROp.RET:
            if new.src1 and call_dest:
                inlined.append(IRInstr(
                    op=IROp.MOV, dest=ret_collector, src1=new.src1))
                has_ret_value = True
            inlined.append(IRInstr(op=IROp.BRANCH, label=end_label))
            continue

        inlined.append(new)

    # emit end label
    inlined.append(IRInstr(op=IROp.LABEL, label=end_label))

    # map the collector to the caller's dest register
    if call_dest and has_ret_value:
        inlined.append(IRInstr(
            op=IROp.MOV, dest=call_dest, src1=ret_collector))

    return inlined

def _rename_reg(reg: str | None, prefix: str,
                arg_map: dict[str, str]) -> str | None:
    """Rename a virtual register for the inlined context.

    - __argN is replaced with the actual argument register.
    - physical registers (R0-R14) are left untouched.
    - all other registers (virtual tN, %N, __x) get a
      unique prefix to avoid name clashes with the caller.
    """
    if reg is None:
        return None
    # arg binding
    mapped = arg_map.get(reg)
    if mapped is not None:
        return mapped
    # physical registers (R0-R12, R13/SP, R14/LR, R15/PC) are untouched
    if reg.startswith("R") and reg[1:].isdigit():
        return reg
    if reg.startswith("__arg"):
        # unmapped arg — keep as-is (shouldn't happen in valid IR)
        return reg
    # everything else (virtual tN, %N, __x) gets prefixed
    return f"{prefix}{reg}"


def _rename_label(label: str | None, prefix: str) -> str | None:
    """Prefix internal labels to avoid collisions."""
    if label is None:
        return None
    # don't rename global labels (function names, vtable labels, etc.)
    if (label.startswith("__vtable_")
            or label.startswith("__str_")
            or label == "__malloc"
            or label == "__free"
            or label == "__syscall"):
        return label
    # rename internal labels (branch targets within the function body)
    if label.startswith("__"):
        return f"{prefix}{label}"
    # named function calls should not be renamed
    return label


def _clone_instr(instr: IRInstr) -> IRInstr:
    """Shallow-clone an IRInstr."""
    return IRInstr(
        op=instr.op,
        dest=instr.dest,
        src1=instr.src1,
        src2=instr.src2,
        imm=instr.imm,
        label=instr.label,
        asm_lines=list(instr.asm_lines),
        arg_count=instr.arg_count,
        type_size=instr.type_size,
    )


def _compute_eligible(
    all_funcs: dict[str, list[IRInstr]],
    current_instrs: list[IRInstr] | None = None,
) -> set[str]:
    """Return functions whose size and static use count make inlining safe.

    The historical threshold remains in force for functions with multiple
    call sites.  A modestly larger body is eligible only when the complete IR
    snapshot contains at most one direct call to it, avoiding code
    duplication while exposing short-lived wrapper objects to SROA.
    """
    call_counts = {name: 0 for name in all_funcs}
    for body in all_funcs.values():
        _accumulate_static_calls(body, call_counts)

    # Some unit-level callers pass only callee bodies.  Account for their
    # current instruction stream without double-counting a body already in
    # the complete snapshot used by the compiler pipeline.
    if current_instrs is not None and not any(
        current_instrs is body or current_instrs == body
        for body in all_funcs.values()
    ):
        _accumulate_static_calls(current_instrs, call_counts)

    recursive = _recursive_functions(all_funcs)
    virtual_targets = _possible_virtual_targets(all_funcs, current_instrs)
    eligible: set[str] = set()
    for name, body in all_funcs.items():
        if name in _RUNTIME_FUNCTIONS or name in recursive:
            continue
        if len(body) > SINGLE_USE_INLINE_THRESHOLD:
            continue
        if any(i.op == IROp.ASM_INLINE for i in body):
            continue
        if len(body) > INLINE_THRESHOLD:
            if call_counts[name] > 1 or name in virtual_targets:
                continue
        eligible.add(name)
    return eligible


def _accumulate_static_calls(
    instrs: list[IRInstr],
    call_counts: dict[str, int],
) -> None:
    for instr in instrs:
        if instr.op == IROp.CALL and instr.label in call_counts:
            call_counts[instr.label] += 1


def _recursive_functions(
    all_funcs: dict[str, list[IRInstr]],
) -> set[str]:
    """Find direct and indirect recursion in the static call graph."""
    graph = {
        name: {
            instr.label
            for instr in body
            if instr.op == IROp.CALL and instr.label in all_funcs
        }
        for name, body in all_funcs.items()
    }
    recursive: set[str] = set()
    for start in graph:
        pending = list(graph[start])
        visited: set[str] = set()
        while pending:
            current = pending.pop()
            if current == start:
                recursive.add(start)
                break
            if current in visited:
                continue
            visited.add(current)
            pending.extend(graph[current] - visited)
    return recursive


def _possible_virtual_targets(
    all_funcs: dict[str, list[IRInstr]],
    current_instrs: list[IRInstr] | None,
) -> set[str]:
    """Conservatively map unresolved method labels to mangled functions."""
    method_labels = {
        instr.label
        for body in all_funcs.values()
        for instr in body
        if instr.op == IROp.VCALL and instr.label
    }
    if current_instrs is not None:
        method_labels.update(
            instr.label
            for instr in current_instrs
            if instr.op == IROp.VCALL and instr.label
        )
    return {
        name
        for name in all_funcs
        if any(name.endswith(f"_{method}") for method in method_labels)
    }
