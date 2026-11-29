from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field, replace

from src.ir.instructions import IROp, IRInstr
from src.semantic.inheritance import VtableInfo, VtableEntry


@dataclass(frozen=True)
class _Object:
    allocations: frozenset[int]
    size: int | None
    class_name: str | None = None


@dataclass(frozen=True)
class _Address:
    allocations: frozenset[int]
    size: int | None
    offset: int


@dataclass
class _Facts:
    objects: dict[str, _Object] = field(default_factory=dict)
    addresses: dict[str, _Address] = field(default_factory=dict)
    vtables: dict[str, str] = field(default_factory=dict)
    constants: dict[str, int] = field(default_factory=dict)
    parameters: dict[int, str] = field(default_factory=dict)

    def discard(self, register: str | None) -> None:
        self.objects.pop(register, None)
        self.addresses.pop(register, None)
        self.vtables.pop(register, None)
        self.constants.pop(register, None)

    def forget_classes(self, allocations: frozenset[int] | None = None) -> None:
        for register, obj in list(self.objects.items()):
            if allocations is None or obj.allocations & allocations:
                self.objects[register] = replace(obj, class_name=None)


def devirtualize(
    instrs: list[IRInstr],
    vtables: dict[str, VtableInfo],
) -> list[IRInstr]:
    """Resolve virtual calls only from facts valid on every incoming CFG edge.

    The IR is not SSA. A linear scan's last assignment says nothing about which
    predecessor executes, and a loop backedge can change a receiver's class.
    Compute the fixed point first, then rewrite calls from the resulting must
    facts. Different allocations of the same class can still agree at a join.
    """
    if not any(instr.op == IROp.VCALL for instr in instrs):
        return instrs
    # Inline ASM has opaque control flow as well as memory/register effects;
    # an instruction-only CFG cannot prove which source-level blocks it enters.
    if any(instr.op == IROp.ASM_INLINE for instr in instrs):
        return instrs

    blocks, successors, predecessors = _control_flow(instrs)
    outputs: list[_Facts | None] = [None] * len(blocks)
    pending = deque([0])
    queued = {0}
    while pending:
        block = pending.popleft()
        queued.remove(block)
        incoming = [outputs[pred] for pred in predecessors[block]
                    if outputs[pred] is not None]
        if block == 0:
            incoming.append(_Facts())  # Unknown entry values, even with a backedge.
        facts = _meet(incoming)
        start, end = blocks[block]
        for index in range(start, end):
            _advance(facts, instrs[index], index)
        if outputs[block] != facts:
            outputs[block] = facts
            for successor in successors[block]:
                if successor not in queued:
                    pending.append(successor)
                    queued.add(successor)

    result: list[IRInstr] = []
    for block, (start, end) in enumerate(blocks):
        if outputs[block] is None:
            result.extend(instrs[start:end])  # Unreachable code supplies no proof.
            continue
        incoming = [outputs[pred] for pred in predecessors[block]
                    if outputs[pred] is not None]
        if block == 0:
            incoming.append(_Facts())
        facts = _meet(incoming)
        for index in range(start, end):
            instr = instrs[index]
            obj = facts.objects.get(instr.src1)
            table = vtables.get(obj.class_name) if obj is not None else None
            entry = (_slot_lookup(table, instr.imm)
                     if instr.op == IROp.VCALL and table is not None
                     and isinstance(instr.imm, int) else None)
            result.append(replace(instr, op=IROp.CALL, src1=None, src2=None,
                                  imm=None, label=entry.mangled_name)
                          if entry is not None else instr)
            _advance(facts, instr, index)
    return result


def _control_flow(
    instrs: list[IRInstr],
) -> tuple[list[tuple[int, int]], list[list[int]], list[list[int]]]:
    labels = {instr.label: index for index, instr in enumerate(instrs)
              if instr.op == IROp.LABEL}
    leaders = {0, *labels.values()}
    for index, instr in enumerate(instrs[:-1]):
        if instr.op.name.startswith("BRANCH") or instr.op == IROp.RET:
            leaders.add(index + 1)
    starts = sorted(leaders)
    blocks = list(zip(starts, [*starts[1:], len(instrs)]))
    block_at = {start: block for block, (start, _) in enumerate(blocks)}
    successors: list[list[int]] = [[] for _ in blocks]
    predecessors: list[list[int]] = [[] for _ in blocks]
    for block, (_, end) in enumerate(blocks):
        last = instrs[end - 1]
        edges: set[int] = set()
        if last.op.name.startswith("BRANCH") and last.label in labels:
            edges.add(block_at[labels[last.label]])
        if last.op not in {IROp.BRANCH, IROp.RET} and block + 1 < len(blocks):
            edges.add(block + 1)
        successors[block] = sorted(edges)
        for successor in successors[block]:
            predecessors[successor].append(block)
    return blocks, successors, predecessors


def _meet(states: list[_Facts]) -> _Facts:
    """Keep only facts established on every reachable predecessor."""
    if not states:
        return _Facts()
    first = states[0]
    result = _Facts()
    for register, obj in first.objects.items():
        others = [state.objects.get(register) for state in states]
        if any(other is None for other in others):
            continue
        allocations = frozenset().union(*(other.allocations for other in others))
        size = min(other.size for other in others) if all(
            other.size is not None for other in others) else None
        cls = obj.class_name if all(other.class_name == obj.class_name for other in others) else None
        result.objects[register] = _Object(allocations, size, cls)
    for register, address in first.addresses.items():
        others = [state.addresses.get(register) for state in states]
        if any(other is None or other.offset != address.offset for other in others):
            continue
        allocations = frozenset().union(*(other.allocations for other in others))
        size = min(other.size for other in others) if all(
            other.size is not None for other in others) else None
        result.addresses[register] = _Address(allocations, size, address.offset)
    for attribute in ("vtables", "constants", "parameters"):
        initial = getattr(first, attribute)
        setattr(result, attribute, {
            register: value for register, value in initial.items()
            if all(getattr(state, attribute).get(register) == value for state in states)
        })
    return result


def _advance(facts: _Facts, instr: IRInstr, index: int) -> None:
    # Read source facts before a self-MOV or other destination overwrite.
    source_object = facts.objects.get(instr.src1)
    source_address = facts.addresses.get(instr.src1)
    source_table = facts.vtables.get(instr.src1)
    source_constant = facts.constants.get(instr.src1)
    address = _derived_address(facts, instr)
    allocation_size = facts.constants.get(facts.parameters.get(0))
    facts.discard(instr.dest)

    if instr.op in {IROp.CALL, IROp.VCALL, IROp.PRINT_SYSCALL}:
        # A callee can mutate a vtable through passed or previously escaped raw
        # pointers. A method/constructor name is not an effect or purity proof.
        if not (instr.op == IROp.CALL and instr.label == "__malloc"):
            facts.forget_classes()
        for register in [*facts.objects, *facts.addresses, *facts.vtables, *facts.constants]:
            if register.startswith("R") and register[1:].isdigit():
                facts.discard(register)
        facts.parameters.clear()
        if instr.op == IROp.CALL and instr.label == "__malloc" and instr.dest:
            facts.objects[instr.dest] = _Object(frozenset({index}), allocation_size)
        return

    if instr.op == IROp.PARAM and instr.src1:
        facts.parameters[instr.imm or 0] = instr.src1
    elif instr.op == IROp.CONST and instr.dest and isinstance(instr.imm, int):
        facts.constants[instr.dest] = instr.imm & 0xFFFF
    elif instr.op == IROp.LOAD_GLOBAL_ADDR and instr.dest:
        if instr.label and instr.label.startswith("__vtable_"):
            facts.vtables[instr.dest] = instr.label[len("__vtable_"):]
    elif instr.op == IROp.MOV and instr.dest:
        if source_object is not None:
            facts.objects[instr.dest] = source_object
        if source_address is not None:
            facts.addresses[instr.dest] = source_address
        if source_table is not None:
            facts.vtables[instr.dest] = source_table
        if source_constant is not None:
            facts.constants[instr.dest] = source_constant
    elif address is not None and instr.dest:
        facts.addresses[instr.dest] = address
    elif instr.op in {IROp.STORE_8, IROp.STORE_16}:
        target = facts.objects.get(instr.src2)
        if target is not None:
            # A header write invalidates all possible aliases. Establish the
            # new class only for this exact pointer, not a may-alias sibling.
            facts.forget_classes(target.allocations)
            if instr.op == IROp.STORE_16 and source_table is not None:
                facts.objects[instr.src2] = replace(target, class_name=source_table)
        else:
            target_address = facts.addresses.get(instr.src2)
            width = 1 if instr.op == IROp.STORE_8 else 2
            if not (target_address is not None and target_address.size is not None
                    and 2 <= target_address.offset
                    and target_address.offset + width <= target_address.size):
                # Only an in-bounds payload access proves that no object's
                # two-byte vtable header is being overwritten.
                facts.forget_classes()


def _derived_address(facts: _Facts, instr: IRInstr) -> _Address | None:
    if instr.op not in {IROp.ADD, IROp.PTR_ADD}:
        return None
    pairs = [(instr.src1, instr.src2)]
    if instr.op == IROp.ADD:
        pairs.append((instr.src2, instr.src1))
    for base, offset in pairs:
        constant = facts.constants.get(offset)
        if constant is None:
            continue
        if instr.op == IROp.PTR_ADD:
            constant *= instr.type_size
        obj = facts.objects.get(base)
        if obj is not None:
            return _Address(obj.allocations, obj.size, constant & 0xFFFF)
        address = facts.addresses.get(base)
        if address is not None:
            return replace(address, offset=(address.offset + constant) & 0xFFFF)
    return None


def _slot_lookup(vt: VtableInfo, slot: int) -> VtableEntry | None:
    for entry in vt.entries:
        if entry.slot_index == slot:
            return entry
    return None
