from __future__ import annotations

from collections import defaultdict, deque

from src.codegen.cpu_target import asm_is_linear
from src.ir.instructions import IROp, IRInstr


def escape_analyze(instrs: list[IRInstr]) -> list[IRInstr]:
    """Run escape analysis + SROA on one function's instruction list.

    Returns a new instruction list with non-escaping allocations
    replaced by scalar registers and the enclosing malloc/free removed.
    """
    if any(instr.op == IROp.ASM_INLINE and not asm_is_linear(instr.asm_lines) for instr in instrs):
        return instrs

    instrs = _coalesce_alternative_allocations(instrs)

    # 1: find all allocations  (CALL __malloc -> dest register)
    allocs = _find_allocations(instrs)
    if not allocs:
        return instrs

    # 2: determine which allocations escape
    non_escaping = _find_non_escaping(instrs, allocs)
    if not non_escaping:
        return instrs

    # 3: sroa - replace field accesses with scalars
    return _scalarise(instrs, non_escaping)


def _coalesce_alternative_allocations(instrs: list[IRInstr]) -> list[IRInstr]:
    """Sink equivalent branch-local allocations to their sole common join.

    An inlined factory often allocates the same layout in each return arm.
    Keep its *dynamic* allocation and owned pointer, but share the static call.
    Every field is captured at its original store, so later register writes
    cannot change the selected payload. This is not scalar replacement of a
    may-alias pointer: retained aliases, intervening calls and other incoming
    paths all disqualify the transformation.
    """
    allocations = _find_allocations(instrs)
    collectors: dict[str, list[tuple[int, str]]] = defaultdict(list)
    definitions: dict[str, list[int]] = defaultdict(list)
    uses: dict[str, set[int]] = defaultdict(set)
    labels = {instr.label: index for index, instr in enumerate(instrs)
              if instr.op == IROp.LABEL}
    incoming: dict[str, set[int]] = defaultdict(set)
    for index, instr in enumerate(instrs):
        if instr.dest:
            definitions[instr.dest].append(index)
        for source in (instr.src1, instr.src2):
            if source:
                uses[source].add(index)
        if instr.op.name.startswith("BRANCH") and instr.label:
            incoming[instr.label].add(index)
        if instr.op == IROp.MOV and instr.dest and instr.src1 in allocations:
            collectors[instr.dest].append((index, instr.src1))

    replacement: dict[int, list[IRInstr]] = {}
    insertion: dict[int, list[IRInstr]] = {}
    reserved = set(definitions) | set(uses) | set(labels)
    serial = 0

    def fresh() -> str:
        nonlocal serial
        while True:
            serial += 1
            name = f"__allocation_join_{serial}"
            if name not in reserved:
                reserved.add(name)
                return name

    for collector, returns in collectors.items():
        if len(returns) < 2 or definitions[collector] != [i for i, _ in returns]:
            continue
        if len({root for _, root in returns}) != len(returns):
            continue
        joins = {instrs[index + 1].label for index, _ in returns
                 if index + 1 < len(instrs) and instrs[index + 1].op == IROp.BRANCH}
        if len(joins) != 1 or any(index + 1 >= len(instrs) or
                                instrs[index + 1].op != IROp.BRANCH
                                for index, _ in returns):
            continue
        join = next(iter(joins))
        join_index = labels.get(join, -1)
        if join_index <= max(index for index, _ in returns):
            continue
        if incoming[join] != {index + 1 for index, _ in returns}:
            continue
        # No fallthrough predecessor may bypass the arm's assignment.
        if join_index == 0 or instrs[join_index - 1].op != IROp.BRANCH:
            continue
        if any(index < join_index for index in uses[collector]):
            continue

        arms: list[tuple[int, str, str, dict[tuple[int, IROp], list[int]], set[int]]] = []
        valid = True
        for end, root in returns:
            start = allocations[root]
            if (start >= end or start == 0 or instrs[start - 1].op != IROp.PARAM
                    or len(definitions[root]) != 1):
                valid = False
                break
            param = instrs[start - 1]
            sizes = definitions.get(param.src1, [])
            if len(sizes) != 1 or sizes[0] >= start:
                valid = False
                break
            size_instr = instrs[sizes[-1]]
            if size_instr.op != IROp.CONST or not isinstance(size_instr.imm, int):
                valid = False
                break
            size = size_instr.imm
            pointers = {root}
            addresses: dict[str, int] = {}
            constants: dict[str, int] = {}
            vtables: dict[str, str] = {}
            table: str | None = None
            fields: dict[tuple[int, IROp], list[int]] = defaultdict(list)
            remove = {start - 1, start, end}
            for index in range(start + 1, end):
                instr = instrs[index]
                sources = {x for x in (instr.src1, instr.src2) if x}
                if instr.dest:
                    if instr.dest in pointers or instr.dest in addresses or instr.dest in vtables:
                        valid = False
                        break
                    constants.pop(instr.dest, None)
                if instr.op == IROp.CONST and isinstance(instr.imm, int):
                    constants[instr.dest] = instr.imm
                elif instr.op == IROp.MOV and instr.src1 in pointers:
                    pointers.add(instr.dest)
                    remove.add(index)
                elif instr.op == IROp.LOAD_GLOBAL_ADDR and instr.label and instr.label.startswith('__vtable_'):
                    vtables[instr.dest] = instr.label
                    remove.add(index)
                elif instr.op == IROp.ADD and (
                    instr.src1 in pointers and instr.src2 in constants
                    or instr.src2 in pointers and instr.src1 in constants
                ):
                    addresses[instr.dest] = constants[instr.src2] if instr.src1 in pointers else constants[instr.src1]
                    remove.add(index)
                elif instr.op in {IROp.STORE_8, IROp.STORE_16}:
                    if instr.src2 in pointers and instr.op == IROp.STORE_16 and instr.src1 in vtables:
                        candidate_table = vtables[instr.src1]
                        if table is not None and table != candidate_table:
                            valid = False
                            break
                        table = candidate_table
                        remove.add(index)
                    elif instr.src2 in addresses and not (sources & (pointers | set(vtables))):
                        fields[(addresses[instr.src2], instr.op)].append(index)
                    else:
                        valid = False
                        break
                elif instr.op == IROp.LABEL:
                    # A constructor's forward exit label is allowed, but no
                    # edge from outside this initializer may enter its middle.
                    if any(not start < pred < index for pred in incoming[instr.label]):
                        valid = False
                        break
                elif instr.op == IROp.BRANCH:
                    if not index < labels.get(instr.label, -1) <= end:
                        valid = False
                        break
                    # Only a direct jump to the immediately following label:
                    # do not speculate about conditional field initialization.
                    if labels[instr.label] != index + 1:
                        valid = False
                        break
                elif instr.op in {IROp.MOV, IROp.SIGN_EXTEND_8, IROp.AND,
                                  IROp.OR, IROp.XOR, IROp.ADD, IROp.SUB}:
                    if sources & (pointers | set(addresses) | set(vtables)):
                        valid = False
                        break
                else:
                    valid = False
                    break
            if not valid or table is None or not fields:
                valid = False
                break
            region = set(range(start, end + 1))
            if any(not uses[name] <= region for name in pointers | set(addresses) | set(vtables)):
                valid = False
                break
            # No overlapping field widths or out-of-object writes.
            occupied: set[int] = {0, 1}
            for offset, op in fields:
                cells = set(range(offset, offset + (1 if op == IROp.STORE_8 else 2)))
                if offset < 2 or max(cells) >= size or occupied & cells:
                    valid = False
                    break
                occupied.update(cells)
            if not valid or set(range(size)) != occupied:
                valid = False
                break
            arms.append((size, table, root, fields, remove))
        if not valid or not arms:
            continue
        size, table, _, fields, _ = arms[0]
        if any(other_size != size or other_table != table or set(other_fields) != set(fields)
               for other_size, other_table, _, other_fields, _ in arms):
            continue
        selected = {field: fresh() for field in fields}
        local_replacements: dict[int, list[IRInstr]] = {}
        for _, _, _, arm_fields, remove in arms:
            for index in remove:
                local_replacements[index] = []
            for field, stores in arm_fields.items():
                for index in stores:
                    local_replacements[index] = [IRInstr(
                        op=IROp.MOV, dest=selected[field], src1=instrs[index].src1)]
        if replacement.keys() & local_replacements.keys() or join_index in insertion:
            continue
        size_reg, table_reg = fresh(), fresh()
        at_join = [
            IRInstr(op=IROp.CONST, dest=size_reg, imm=size),
            IRInstr(op=IROp.PARAM, src1=size_reg, imm=0),
            IRInstr(op=IROp.CALL, dest=collector, label='__malloc', arg_count=1),
            IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest=table_reg, label=table),
            IRInstr(op=IROp.STORE_16, src1=table_reg, src2=collector),
        ]
        for (offset, op), value in selected.items():
            offset_reg, address = fresh(), fresh()
            at_join.extend([
                IRInstr(op=IROp.CONST, dest=offset_reg, imm=offset),
                IRInstr(op=IROp.ADD, dest=address, src1=collector, src2=offset_reg),
                IRInstr(op=op, src1=value, src2=address),
            ])
        replacement.update(local_replacements)
        insertion[join_index] = at_join
    if not replacement:
        return instrs
    result: list[IRInstr] = []
    for index, instr in enumerate(instrs):
        result.extend(replacement.get(index, [instr]))
        result.extend(insertion.get(index, []))
    return result

def _is_physical(register: str | None) -> bool:
    return bool(register) and register[0] == "R" and register[1:].isdigit()


def _find_allocations(instrs: list[IRInstr]) -> dict[str, int]:
    """Return a dict of  allocating_register -> index_in_instrs  for
    every CALL __malloc in the stream.
    """
    allocs: dict[str, int] = {}
    for i, instr in enumerate(instrs):
        if (instr.op == IROp.CALL
                and instr.label == "__malloc"
                and instr.dest):
            allocs[instr.dest] = i
    return allocs

def _find_non_escaping(
    instrs: list[IRInstr],
    allocs: dict[str, int],
) -> set[str]:
    """Return the subset of allocation registers that do NOT escape."""
    escaping: set[str] = set()
    non_param_escaping: set[str] = set()

    # This IR is not SSA: an inlined return collector can receive DIFFERENT
    # allocations on its two predecessor paths. Last-write-wins aliases would
    # scalarise one arm and leave an undefined pointer at the merge. Compute
    # all possible roots first; only singleton aliases admit this scalar pass.
    # Inline assembly reads and writes physical registers the IR cannot follow:
    # a move through one is never an alias. A pointer moved into one escapes,
    # and a value moved out of one is unknown.
    users: dict[str, set[str]] = defaultdict(set)
    for instr in instrs:
        if (instr.op == IROp.MOV and instr.dest and instr.src1
                and not _is_physical(instr.dest) and not _is_physical(instr.src1)):
            users[instr.src1].add(instr.dest)
    possible: dict[str, set[str]] = defaultdict(set)
    pending = deque((root, root) for root in allocs)
    while pending:
        name, root = pending.popleft()
        if root in possible[name]:
            continue
        possible[name].add(root)
        pending.extend((user, root) for user in users[name])
    for roots in possible.values():
        if len(roots) > 1:
            escaping.update(roots)
            non_param_escaping.update(roots)
    for instr in instrs:
        roots = possible.get(instr.dest, set())
        if not roots:
            continue
        if (instr.op == IROp.CALL and instr.label == '__malloc'
                or instr.op == IROp.MOV and possible.get(instr.src1)):
            continue
        # A borrowed/null/non-pointer definition is another reaching value,
        # even though it has no allocation root to union into this set.
        escaping.update(roots)
        non_param_escaping.update(roots)
    aliases = {name: next(iter(roots)) for name, roots in possible.items()
               if len(roots) == 1}

    # Field addresses are observable pointers too. A scalar replacement is
    # valid only when every such address is consumed by a supported field
    # load/store (or another MOV alias), never returned/passed/stored as data.
    constant_defs: dict[str, set[int | None]] = defaultdict(set)
    for instr in instrs:
        if instr.dest:
            constant_defs[instr.dest].add(
                instr.imm if instr.op == IROp.CONST and isinstance(instr.imm, int) else None)
    field_locations: dict[str, set[tuple[str, int]]] = defaultdict(set)
    derived_pending: deque[tuple[str, str, int]] = deque()
    derived_definitions: set[int] = set()
    for index, instr in enumerate(instrs):
        if instr.op == IROp.ADD and instr.dest:
            for pointer, offset in ((instr.src1, instr.src2), (instr.src2, instr.src1)):
                roots = possible.get(pointer, set())
                if not roots:
                    continue
                values = constant_defs.get(offset, set())
                if len(values) != 1 or None in values:
                    escaping.update(roots)
                    non_param_escaping.update(roots)
                else:
                    value = next(iter(values))
                    derived_pending.extend((instr.dest, root, value) for root in roots)
                    derived_definitions.add(index)
    while derived_pending:
        name, root, offset = derived_pending.popleft()
        if (root, offset) in field_locations[name]:
            continue
        field_locations[name].add((root, offset))
        derived_pending.extend((user, root, offset) for user in users[name])
    field_roots = {name: {root for root, _ in locations}
                   for name, locations in field_locations.items()}
    for name, locations in field_locations.items():
        if len(locations) > 1:
            escaping.update(field_roots[name])
            non_param_escaping.update(field_roots[name])
    ranges: dict[str, set[tuple[int, int]]] = defaultdict(set)
    for index, instr in enumerate(instrs):
        roots = field_roots.get(instr.dest, set())
        if roots and index not in derived_definitions and not (
                instr.op == IROp.MOV and instr.src1 in field_locations):
            escaping.update(roots)
            non_param_escaping.update(roots)
        for source in (instr.src1, instr.src2):
            roots = field_roots.get(source, set())
            if not roots:
                continue
            allowed = (
                instr.op == IROp.MOV and source == instr.src1 and not _is_physical(instr.dest)
                or instr.op in {IROp.LOAD_8, IROp.LOAD_16} and source == instr.src1
                or instr.op in {IROp.STORE_8, IROp.STORE_16}
                and source == instr.src2 and instr.src1 not in field_roots
            )
            if not allowed:
                escaping.update(roots)
                non_param_escaping.update(roots)
            if instr.op in {IROp.LOAD_8, IROp.LOAD_16, IROp.STORE_8, IROp.STORE_16}:
                width = 1 if instr.op in {IROp.LOAD_8, IROp.STORE_8} else 2
                for root, offset in field_locations[source]:
                    ranges[root].add((offset, width))
    for root, accesses in ranges.items():
        cells: dict[int, tuple[int, int]] = {}
        for offset, width in accesses:
            for cell in range(offset, offset + width):
                if cell in cells and cells[cell] != (offset, width):
                    escaping.add(root)
                    non_param_escaping.add(root)
                cells[cell] = (offset, width)
    # One static allocation site in a loop can denote several simultaneously
    # live objects. This scalar pass has no per-iteration storage/liveness proof.
    label_positions = {instr.label: index for index, instr in enumerate(instrs)
                       if instr.op == IROp.LABEL}
    for index, instr in enumerate(instrs):
        if instr.op.name.startswith('BRANCH') and instr.label in label_positions:
            begin = label_positions[instr.label]
            if begin <= index:
                for root, allocation in allocs.items():
                    if begin <= allocation <= index:
                        escaping.add(root)
                        non_param_escaping.add(root)

    def _root(reg: str) -> str | None:
        """Resolve a register to its allocation root (if any)."""
        if reg in allocs:
            return reg
        return aliases.get(reg)

    vtable_regs: set[str] = set()

    for instr in instrs:
        # Returning or otherwise using the pointer value itself makes the
        # allocation observable.  SROA only understands object field accesses,
        # not raw pointer identity/arithmetic.
        if instr.op == IROp.RET and instr.src1:
            root = _root(instr.src1)
            if root:
                escaping.add(root)
                non_param_escaping.add(root)

        if instr.op == IROp.MOV and _is_physical(instr.dest) and instr.src1:
            root = _root(instr.src1)
            if root:
                escaping.add(root)
                non_param_escaping.add(root)

        if instr.op in {
            IROp.SUB, IROp.MUL, IROp.DIV, IROp.MOD,
            IROp.UDIV, IROp.UMOD, IROp.RSB,
            IROp.AND, IROp.OR, IROp.XOR, IROp.NOT, IROp.BIC,
            IROp.SHL, IROp.SHR, IROp.ASR,
            IROp.FADD, IROp.FSUB, IROp.FMUL, IROp.FDIV, IROp.FCMP,
            IROp.CMP, IROp.SIGN_EXTEND_8, IROp.PRINT_SYSCALL,
            IROp.PTR_ADD, IROp.ABS, IROp.MAX, IROp.MIN,
        }:
            for src in (instr.src1, instr.src2):
                if src:
                    root = _root(src)
                    if root:
                        escaping.add(root)
                        non_param_escaping.add(root)

        # PARAM src1 -> the object is being passed as an argument
        if instr.op == IROp.PARAM and instr.src1:
            root = _root(instr.src1)
            if root:
                # mark as escaping unless the next CALL is __free
                # (I will check this in the context scan below)
                escaping.add(root)

        # VCALL with source as object -> not devirtualized, escapes
        if instr.op == IROp.VCALL and instr.src1:
            root = _root(instr.src1)
            if root:
                escaping.add(root)
                non_param_escaping.add(root)

        # STORE where the value being stored is the allocation pointer
        # (not where the allocation pointer is the address)
        if instr.op in (IROp.STORE_8, IROp.STORE_16) and instr.src1:
            root = _root(instr.src1)
            if root:
                # however STORE_16 vtable_reg, obj is storing into the
                # object, not storing the object somewhere. That's the
                # case when src2 == root (the object is the address).
                if instr.src2 and _root(instr.src2) == root:
                    pass  # writing a field into our own object - safe
                else:
                    escaping.add(root)
                    non_param_escaping.add(root)

        if instr.op in (IROp.STORE_8, IROp.STORE_16) and instr.src2:
            root = _root(instr.src2)
            if root:
                is_vtable_store = instr.op == IROp.STORE_16 and instr.src1 in vtable_regs
                if not is_vtable_store:
                    escaping.add(root)
                    non_param_escaping.add(root)

        if instr.op in (IROp.LOAD_8, IROp.LOAD_16) and instr.src1:
            root = _root(instr.src1)
            if root:
                escaping.add(root)
                non_param_escaping.add(root)

        if instr.dest:
            vtable_regs.discard(instr.dest)
        if (
            instr.op == IROp.LOAD_GLOBAL_ADDR
            and instr.dest
            and instr.label
            and instr.label.startswith("__vtable_")
        ):
            vtable_regs.add(instr.dest)
        elif instr.op == IROp.MOV and instr.dest and instr.src1 in vtable_regs:
            vtable_regs.add(instr.dest)

    # 2nd pass: un-escape allocations that are ONLY passed to __free.
    # The first pass conservatively marked all PARAM uses as escaping;
    # now refine.
    refined_escaping = set(escaping)
    for root in escaping:
        if root not in non_param_escaping and _only_param_use_is_free(instrs, root, aliases):
            refined_escaping.discard(root)

    return set(allocs.keys()) - refined_escaping


def _only_param_use_is_free(
    instrs: list[IRInstr],
    alloc_reg: str,
    aliases: dict[str, str],
) -> bool:
    """Only a known deallocation is removable; constructors must be inlined.

    A method name cannot prove that its body has no observable effects.
    """
    regs = {alloc_reg} | {a for a, r in aliases.items() if r == alloc_reg}

    i = 0
    while i < len(instrs):
        instr = instrs[i]
        if instr.op == IROp.PARAM and instr.src1 in regs:
            # find the subsequent CALL
            call = _find_next_call(instrs, i + 1)
            if call is None:
                return False
            label = call.label or ""
            if label != "__free":
                # passed to an arbitrary function - not safe
                return False
        i += 1
    return True


def _find_next_call(instrs: list[IRInstr], start: int) -> IRInstr | None:
    """Find the next call-like instruction at or after *start*."""
    for i in range(start, len(instrs)):
        if instrs[i].op in (IROp.CALL, IROp.VCALL):
            return instrs[i]
        # stop if we hit a label (different basic block)
        if instrs[i].op == IROp.LABEL:
            return None
    return None

def _scalarise(
    instrs: list[IRInstr],
    non_escaping: set[str],
) -> list[IRInstr]:
    """Replace field accesses on non-escaping objects with scalar registers
    and remove the enclosing malloc/free calls.

    Field accesses are recognised as:
        CONST off_reg, <offset>
        ADD   addr_reg, obj_reg, off_reg
        STORE_8/STORE_16 val_reg, addr_reg        <- field write
        LOAD_8/LOAD_16   dest, addr_reg           <- field read

    They get replaced with:
        MOV __scalar_<obj>_<offset>, val_reg  (write)
        MOV dest, __scalar_<obj>_<offset>     (read)
    """
    aliases: dict[str, str] = {}
    const_vals: dict[str, int] = {}
    addr_to_field: dict[str, tuple[str, int]] = {}
    vtable_vals: set[str] = set()
    killed_roots: set[str] = set()

    def _root(reg: str | None) -> str | None:
        if reg is None:
            return None
        if reg in non_escaping and reg not in killed_roots:
            return reg
        root = aliases.get(reg)
        if root in killed_roots:
            return None
        return root

    def _clear_dest(dest: str | None) -> None:
        if dest is None:
            return
        aliases.pop(dest, None)
        const_vals.pop(dest, None)
        addr_to_field.pop(dest, None)
        vtable_vals.discard(dest)

    def _update_facts(instr: IRInstr) -> None:
        source_root = _root(instr.src1) if instr.op == IROp.MOV else None
        source_vtable = instr.op == IROp.MOV and instr.src1 in vtable_vals
        if instr.dest:
            if instr.dest in non_escaping and instr.dest != instr.src1:
                killed_roots.add(instr.dest)
            _clear_dest(instr.dest)
        if instr.op == IROp.CONST and instr.dest and isinstance(instr.imm, int):
            const_vals[instr.dest] = instr.imm
        elif (instr.op == IROp.LOAD_GLOBAL_ADDR
              and instr.dest
              and instr.label
              and instr.label.startswith("__vtable_")):
            vtable_vals.add(instr.dest)
        elif instr.op == IROp.MOV and instr.dest:
            if source_root:
                aliases[instr.dest] = source_root
            if source_vtable:
                vtable_vals.add(instr.dest)

    # track which alloc regs correspond to which PARAM+CALL sequences to remove.
    alloc_call_indices = _find_alloc_free_indices(instrs, non_escaping, {})
    remove_indices: set[int] = set(alloc_call_indices)

    # Rewrite loads/stores while maintaining live alias, constant, and address facts.
    result: list[IRInstr] = []
    for i, instr in enumerate(instrs):
        if i in remove_indices:
            continue

        if instr.op == IROp.MOV and instr.src1 in addr_to_field and instr.dest:
            field = addr_to_field[instr.src1]
            _clear_dest(instr.dest)
            addr_to_field[instr.dest] = field
            continue

        # addr = obj + constant offset.  Track only while addr remains live.
        if instr.op == IROp.ADD and instr.dest and instr.src1 and instr.src2:
            root1 = _root(instr.src1)
            root2 = _root(instr.src2)
            if root1 and instr.src2 in const_vals:
                if instr.dest in non_escaping:
                    killed_roots.add(instr.dest)
                _clear_dest(instr.dest)
                addr_to_field[instr.dest] = (root1, const_vals[instr.src2])
                continue
            if root2 and instr.src1 in const_vals:
                if instr.dest in non_escaping:
                    killed_roots.add(instr.dest)
                _clear_dest(instr.dest)
                addr_to_field[instr.dest] = (root2, const_vals[instr.src1])
                continue

        # STORE val, addr  where addr is obj+offset -> scalar write.
        # Byte stores must preserve CPU memory semantics by truncating to
        # the low 8 bits; a following SIGN_EXTEND_8 still handles signed
        # byte loads correctly.
        if instr.op in (IROp.STORE_8, IROp.STORE_16) and instr.src2 in addr_to_field:
            obj_root, offset = addr_to_field[instr.src2]
            scalar = _scalar_name(obj_root, offset)
            if instr.op == IROp.STORE_8:
                mask = f"{scalar}_mask"
                result.append(IRInstr(op=IROp.CONST, dest=mask, imm=0xFF))
                result.append(IRInstr(op=IROp.AND, dest=scalar, src1=instr.src1, src2=mask))
            else:
                result.append(IRInstr(op=IROp.MOV, dest=scalar, src1=instr.src1))
            continue

        # STORE_16 directly into obj (offset 0 = vtable ptr write)
        if instr.op == IROp.STORE_16 and instr.src2:
            root = _root(instr.src2)
            if root and instr.src1 in vtable_vals:
                # this is the vtable pointer store - just remove it
                continue

        # LOAD dest, addr  where addr is obj+offset -> scalar read
        if instr.op in (IROp.LOAD_8, IROp.LOAD_16) and instr.src1 in addr_to_field:
            obj_root, offset = addr_to_field[instr.src1]
            scalar = _scalar_name(obj_root, offset)
            result.append(IRInstr(op=IROp.MOV, dest=instr.dest, src1=scalar))
            _update_facts(instr)
            continue

        # LOAD_16 directly from obj (offset 0 = vtable ptr read)
        if instr.op == IROp.LOAD_16 and instr.src1:
            root = _root(instr.src1)
            if root:
                # vtable ptr load on a scalarised object - can be removed
                # unless someone actually uses the vtable (which shouldn't
                # happen after devirtualisation).
                continue

        # MOV propagating a scalarised object pointer - remove
        # (DCE will clean up later, but removing here avoids reading
        # a register whose definition was already removed.)
        if instr.op == IROp.MOV and instr.src1:
            root = _root(instr.src1)
            if root:
                # this MOV copies the (now-scalarised) pointer - skip it.
                _update_facts(instr)
                continue

        result.append(instr)
        _update_facts(instr)

    return result


def _scalar_name(obj_reg: str, offset: int) -> str:
    """Generate a unique scalar register name for a field."""
    return f"__scalar_{obj_reg}_off{offset}"


def _find_alloc_free_indices(
    instrs: list[IRInstr],
    non_escaping: set[str],
    aliases: dict[str, str],
) -> set[int]:
    """Find indices of instructions that are part of the malloc/free
    lifecycle of non-escaping objects and should be removed.
    """
    remove: set[int] = set()
    regs = set(non_escaping) | {a for a, r in aliases.items() if r in non_escaping}
    alias_users: dict[str, set[str]] = defaultdict(set)
    for instr in instrs:
        if instr.op == IROp.MOV and instr.src1 and instr.dest:
            alias_users[instr.src1].add(instr.dest)
    pending = deque(regs)
    while pending:
        source = pending.popleft()
        for alias in alias_users[source]:
            if alias not in regs:
                regs.add(alias)
                pending.append(alias)

    # find __malloc CALL and its preceding PARAM(size)
    for i, instr in enumerate(instrs):
        if (instr.op == IROp.CALL
                and instr.label == "__malloc"
                and instr.dest in non_escaping):
            remove.add(i)
            # look backward for the PARAM that feeds the size
            for j in range(i - 1, max(i - 5, -1), -1):
                if instrs[j].op == IROp.PARAM:
                    remove.add(j)
                    # Its CONST can have other uses; ordinary DCE decides
                    # whether that definition is dead after removing PARAM.
                    break

    # find __free CALL and its preceding PARAM(obj)
    for i, instr in enumerate(instrs):
        if instr.op == IROp.CALL and instr.label == "__free":
            # check if the preceding PARAM passes a non-escaping object
            for j in range(i - 1, max(i - 5, -1), -1):
                if instrs[j].op == IROp.PARAM and instrs[j].src1 in regs:
                    remove.add(i)
                    remove.add(j)
                    break


    return remove
