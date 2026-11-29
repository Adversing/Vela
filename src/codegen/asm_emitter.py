from __future__ import annotations

from src.ir.instructions import IROp, IRInstr
from src.codegen.register_allocator import RegisterAllocator
from src.codegen.calling_convention import emit_prologue, emit_epilogue, ARG_REGS
from src.codegen.memory_layout import MemoryLayout
from src.codegen.runtime import emit_runtime
from src.codegen.cpu_target import (
    CpuSymbols, RUNTIME_DATA, asm_control_flow,
    bind_inline_asm, code_pointer, strip_source_comments,
)
from src.semantic.type_checker import TypeChecker
from src.optimizer.peephole import peephole_optimize
from src.errors import CodeGenError


class AsmEmitter:
    def __init__(self, checker: TypeChecker) -> None:
        self._tc = checker
        self.symbols = CpuSymbols()
        self._layout = MemoryLayout(checker, self.symbols)
        self._output: list[str] = []
        self._uid = 0

    def _next_uid(self) -> int:
        self._uid += 1
        return self._uid

    def emit(self, func_ir: dict[str, list[IRInstr]]) -> str:
        """Produce the complete .de1 file as a string."""
        if "main" not in func_ir:
            raise CodeGenError("program entry point 'main' is not defined")
        entry = "main"
        for name in func_ir:
            self.symbols.function(name)
        self._asm_blocks: dict[tuple[str, int], tuple[str, int]] = {}
        for name, instrs in func_ir.items():
            for index, instr in enumerate(instrs):
                if instr.op == IROp.ASM_INLINE:
                    block = (name, index)
                    self._asm_blocks[(name, id(instr))] = block
                    self.symbols.register_inline(block, name, instr.asm_lines)
        func_ir = self._prune_unreachable_functions(func_ir, entry)
        self._func_ir = func_ir  # store for OnFree resolution
        runtime_usage = self._compute_runtime_usage(func_ir)
        self._full_vtables = any(
            instr.op == IROp.VCALL
            for instrs in func_ir.values()
            for instr in instrs
        ) or runtime_usage["uses_vdispatch"]

        self._scan_pools(func_ir)
        self._layout.configure_runtime_usage(
            uses_heap=(runtime_usage["uses_malloc"] or runtime_usage["uses_free"]),
            uses_syscall=runtime_usage["uses_syscall"],
        )

        data_lines = self._layout.build()
        self._output.extend(data_lines)
        self._output.append("")

        vtable_init = self._build_vtable_init()

        self._output.append(f"{self.symbols.entry()}:")

        # Heap bootstrap is needed only when allocation can happen.
        if runtime_usage["uses_malloc"] or runtime_usage["uses_free"]:
            self._output.extend(code_pointer("R0", f"({self.symbols.end()} + 4)"))
            self._output.append(f"    MOV R12, ={self.symbols.data('__heap_start')}")
            self._output.append("    SAVEM R0, [R12]")

        if vtable_init:
            self._output.extend(vtable_init)
        self._output.extend(self._build_static_init())

        # call entry function via BL so that R14 (LR) is set correctly.
        # Without this, R14 = 0 at boot and main's MOV PC, R14 would
        # jump to address 0, causing an infinite loop.
        if entry in func_ir:
            self._output.append(f"    BL {self.symbols.function(entry)}")
            self._output.append(f"    B {self.symbols.end()}")
            self._output.append("")
            self._output.append(f"{self.symbols.function(entry)}:")
            self._emit_function_body(entry, func_ir[entry])
        self._output.append("")

        # emit all other funcs
        for func_name, instrs in func_ir.items():
            if func_name == entry:
                continue  # already emitted inline above
            self._emit_function(func_name, instrs)
            self._output.append("")

        # emit only runtime helpers that are actually referenced by IR
        self._output.extend(
            emit_runtime(
                symbols=self.symbols,
                include_syscall=runtime_usage["uses_syscall"],
                include_vdispatch=runtime_usage["uses_vdispatch"],
                include_malloc=runtime_usage["uses_malloc"],
                include_free=runtime_usage["uses_free"],
                protect_statics=bool(self._tc.static_objects),
            )
        )

        if self._tc.static_objects:
            self._output.extend([
                f"{self.symbols.runtime('__static_write_trap')}:",
                "    MOV R0, =65535",
                f"    B {self.symbols.end()}",
            ])
        self._output.append("")
        self._output.append(f"{self.symbols.end()}:")

        self._output = peephole_optimize(
            self._output, generated_labels=self.symbols.generated_locals,
            protected_labels=self.symbols.protected,
        )

        return strip_source_comments("\n".join(self._output))

    def _prune_unreachable_functions(
        self,
        func_ir: dict[str, list[IRInstr]],
        entry: str,
    ) -> dict[str, list[IRInstr]]:
        """Drop unused function bodies when static calls fully describe reachability.

        Imported stdlib modules can define many methods, and the target CPU can
        benefits from small code and data images. Once devirtualizing
        and inlining have removed dynamic dispatch, keeping unrelated method
        bodies only increases addresses and can make otherwise valid programs
        unencodable.  If a reachable VCALL remains, keep everything because the
        possible runtime targets are intentionally conservative.
        """
        if entry not in func_ir:
            return func_ir

        roots = {entry}
        roots.update(f"__static_init_{name}" for name in self._tc.static_objects)
        roots.update(name for name in func_ir if name.endswith("_OnFree"))

        reachable: set[str] = set()
        stack = list(roots)
        has_vcall = False
        has_dynamic_asm_control = False
        while stack:
            name = stack.pop()
            if name in reachable or name not in func_ir:
                continue
            reachable.add(name)
            for instr in func_ir[name]:
                if instr.op == IROp.VCALL:
                    has_vcall = True
                if instr.op == IROp.CALL and instr.label in func_ir:
                    stack.append(instr.label)
                if instr.op == IROp.ASM_INLINE:
                    targets, dynamic, _ = asm_control_flow(instr.asm_lines)
                    for target in tuple(targets):
                        inline = self.symbols.inline_definition(None, target)
                        if inline:
                            stack.append(inline[0])
                            targets.remove(target)
                    has_dynamic_asm_control |= dynamic
                    has_vcall |= "__vdispatch" in targets
                    stack.extend(target for target in targets if target in func_ir)

        if has_vcall or has_dynamic_asm_control:
            return func_ir

        return {name: body for name, body in func_ir.items() if name in reachable}

    def _compute_runtime_usage(self, func_ir: dict[str, list[IRInstr]]) -> dict[str, bool]:
        """Detect which runtime helper functions are actually needed."""
        uses_syscall = False
        uses_vdispatch = False
        uses_malloc = False
        uses_free = False

        for instrs in func_ir.values():
            for instr in instrs:
                if instr.op == IROp.PRINT_SYSCALL:
                    uses_syscall = True
                elif instr.op == IROp.VCALL:
                    uses_vdispatch = True
                elif instr.op == IROp.CALL:
                    if instr.label == "__malloc":
                        uses_malloc = True
                    elif instr.label == "__free":
                        uses_free = True
                elif instr.op == IROp.ASM_INLINE:
                    targets, dynamic, _ = asm_control_flow(instr.asm_lines)
                    targets = {target for target in targets
                               if not self.symbols.inline_definition(None, target)}
                    targets.update(RUNTIME_DATA[name] for name in tuple(targets)
                                   if name in RUNTIME_DATA)
                    if dynamic:
                        uses_syscall = True
                        uses_vdispatch = True
                        uses_malloc = True
                        uses_free = True
                    uses_syscall |= "__syscall" in targets
                    uses_vdispatch |= "__vdispatch" in targets
                    uses_malloc |= "__malloc" in targets
                    uses_free |= "__free" in targets

        return {
            "uses_syscall": uses_syscall,
            "uses_vdispatch": uses_vdispatch,
            "uses_malloc": uses_malloc,
            "uses_free": uses_free,
        }

    def _scan_pools(self, func_ir: dict[str, list[IRInstr]]) -> None:
        """Reserve FP16 pool entries before emitting the data section."""
        for instrs in func_ir.values():
            for instr in instrs:
                if instr.op == IROp.FCONST and isinstance(instr.imm, float):
                    self._layout.get_float_label(instr.imm)

    def _resolve_onfree_label(self, cls_name: str) -> str:
        """Walk parent chain to find nearest class with its own OnFree."""
        if f"{cls_name}_OnFree" in self._func_ir:
            return f"{cls_name}_OnFree"
        cls = self._tc.class_decls.get(cls_name)
        if cls and cls.parent and cls.parent in self._tc.class_decls:
            return self._resolve_onfree_label(cls.parent)
        return f"{cls_name}_OnFree"  # fallback

    def _build_vtable_init(self) -> list[str]:
        """Build code to initialize vtable data with method pointers at startup.

        Vtable layout: [class_size (2B)] [OnFree ptr (2B)] [method_0 (2B)] ...
        """
        lines: list[str] = []
        for cls_name, vt in self._tc.vtables.items():
            vtable_label = self.symbols.data(f"__vtable_{cls_name}")
            # use R0 as base addr, R1 as value scratch
            lines.append(f"    MOV R0, ={vtable_label}")
            # slot 0: class size
            lines.append(f"    MOV R1, V{vt.class_size}")
            lines.append(f"    SAVEM R1, [R0]")
            lines.append(f"    ADD R0, R0, V2")
            # slot 1: OnFree pointer - walk parent chain if needed
            onfree_label = self._resolve_onfree_label(cls_name)
            lines.extend(code_pointer("R1", self.symbols.function(onfree_label)))
            lines.append(f"    SAVEM R1, [R0]")
            lines.append(f"    ADD R0, R0, V2")
            if not getattr(self, "_full_vtables", True):
                continue
            # method slots
            for entry in vt.entries:
                lines.extend(code_pointer("R1", self.symbols.function(entry.mangled_name)))
                lines.append(f"    SAVEM R1, [R0]")
                if entry != vt.entries[-1]:
                    lines.append(f"    ADD R0, R0, V2")
        return lines

    def _build_static_init(self) -> list[str]:
        """Initialize source objects without allocating, granting only self writes."""
        lines: list[str] = []
        for name, declaration in self._tc.static_objects.items():
            cls_name = declaration.initializer.class_name
            lines.extend([
                f"    MOV R0, ={self.symbols.data(name)}",
                f"    MOV R1, ={self.symbols.data('__vtable_' + cls_name)}",
                "    SAVEM R1, [R0]",
            ])
        # Initialize ordinary reference globals before invoking constructors.
        from src.parser.ast_nodes import IdentifierExpr
        for name, _, initializer in self._tc.globals:
            if name not in self._tc.static_objects and isinstance(initializer, IdentifierExpr):
                lines.extend([
                    f"    MOV R0, ={self.symbols.data(initializer.name)}",
                    f"    MOV R1, ={self.symbols.data(name)}",
                    "    SAVEM R0, [R1]",
                ])
        for name, declaration in self._tc.static_objects.items():
            size = self._tc.vtables[declaration.initializer.class_name].class_size
            lines.extend([
                f"    MOV R0, ={self.symbols.data(name)}",
                f"    MOV R1, ={self.symbols.data('__static_region_begin')}",
                "    SAVEM R0, [R1]",
                f"    ADD R0, R0, V{size}",
                f"    MOV R1, ={self.symbols.data('__static_init_end')}",
                "    SAVEM R0, [R1]",
                f"    BL {self.symbols.function('__static_init_' + name)}",
                "    MOV R0, V0",
                f"    MOV R1, ={self.symbols.data('__static_region_begin')}",
                "    SAVEM R0, [R1]",
                f"    MOV R1, ={self.symbols.data('__static_init_end')}",
                "    SAVEM R0, [R1]",
            ])
        return lines

    def _guard_static_store(self, lines: list[str], source: str, address: str, size: int) -> None:
        if not self._tc.static_objects:
            return
        first, second = [reg for reg in ("R9", "R8", "R7", "R6")
                         if reg not in {source, address}][:2]
        allowed = self.symbols.local("static_store", self._next_uid())
        trap = self.symbols.runtime("__static_write_trap")
        lines.extend([
            f"    PUSH {first}", f"    PUSH {second}",
            f"    MOV {first}, ={self.symbols.data('__static_region_begin')}",
        ])
        if size == 2:
            lines.append(f"    SUB {first}, {first}, V1")
        lines.extend([
            f"    CMP {address}, {first}", f"    BCC {allowed}",
            f"    MOV {first}, ={self.symbols.data('__static_region_end')}",
            f"    CMP {address}, {first}", f"    BCS {allowed}",
            f"    MOV {first}, ={self.symbols.data('__static_region_begin')}",
            f"    MOVM {second}, [{first}]",
            f"    CMP {second}, V0", f"    BEQ {trap}",
            f"    CMP {address}, {second}", f"    BCC {trap}",
            f"    MOV {first}, ={self.symbols.data('__static_init_end')}",
            f"    MOVM {second}, [{first}]",
        ])
        if size == 2:
            lines.append(f"    SUB {second}, {second}, V1")
        lines.extend([
            f"    CMP {address}, {second}", f"    BCS {trap}",
            f"{allowed}:", f"    POP {second}", f"    POP {first}",
        ])

    def _emit_function(self, name: str, instrs: list[IRInstr]) -> None:
        """Emit a labelled function (label + body)."""
        self._output.append(f"{self.symbols.function(name)}:")
        self._emit_function_body(name, instrs)

    def _emit_function_body(self, name: str, instrs: list[IRInstr]) -> None:
        """Emit function body (prologue + instructions + epilogue), no label."""
        # A BL emitted from inline assembly clobbers LR just like an IR call.
        is_leaf = not any(
            i.op in (IROp.CALL, IROp.VCALL, IROp.PRINT_SYSCALL)
            or (
                i.op == IROp.ASM_INLINE
                and asm_control_flow(i.asm_lines)[2]
            )
            for i in instrs
        )
        uses_stack_args = self._uses_stack_args(instrs)
        frame_is_leaf = is_leaf and not uses_stack_args

        # register allocation (pass is_leaf so allocator can prefer caller-saved)
        allocator = RegisterAllocator()
        alloc = allocator.allocate(instrs, is_leaf=is_leaf)
        allocator.callee_saved_used.update(
            self._callee_saved_scratch_used(instrs, alloc, allocator)
        )

        # prologue
        prologue = emit_prologue(
            allocator.callee_saved_used,
            allocator.spill_size,
            frame_is_leaf,
        )
        self._output.extend(prologue)

        # track whether we already emitted the epilogue label
        epilogue_label = self.symbols.local(name, ("epilogue",))
        #needs_epilogue_label = False

        pending_params: list[IRInstr] = []

        # emit body
        for instr in instrs:
            if instr.op == IROp.LABEL:
                if pending_params:
                    pending_params.clear()
                if instr.label == name:
                    continue  # skip function label (already emitted)
                self._output.append(f"{self.symbols.local(name, instr.label)}:")
                continue

            if instr.op == IROp.PARAM:
                pending_params.append(instr)
                continue

            if instr.op in (IROp.CALL, IROp.VCALL):
                self._output.extend(
                    self._emit_call_with_params(
                        instr,
                        pending_params,
                        alloc,
                        allocator,
                        name,
                        frame_is_leaf,
                    )
                )
                pending_params = []
                continue

            lines = self._emit_instr(instr, alloc, allocator, name, frame_is_leaf)
            self._output.extend(lines)

        # epilogue (if not already emitted by RET)
        if instrs and instrs[-1].op != IROp.RET:
            self._output.append(f"{epilogue_label}:")
            self._output.extend(emit_epilogue(allocator.callee_saved_used, frame_is_leaf))

    def _uses_stack_args(self, instrs: list[IRInstr]) -> bool:
        def is_stack_arg(value: str | None) -> bool:
            return bool(value and value.startswith("__arg") and int(value[5:]) >= 4)

        return any(is_stack_arg(instr.dest) or is_stack_arg(instr.src1) or is_stack_arg(instr.src2)
                   for instr in instrs)

    def _callee_saved_scratch_used(
        self,
        instrs: list[IRInstr],
        alloc: dict[str, str],
        allocator: RegisterAllocator,
    ) -> set[str]:
        """Return callee-saved scratch registers used by emission.

        The allocator does not assign R8/R10 to virtual registers, but the
        emitter uses them as temporaries for some lowered operations.  Since
        the ABI defines R8/R10 as callee-saved, functions that use those
        temporaries must save and restore them in the frame.
        """
        used: set[str] = set()
        src2_scratch_ops = {
            IROp.ADD, IROp.SUB, IROp.AND, IROp.OR, IROp.XOR, IROp.BIC,
            IROp.RSB, IROp.MUL, IROp.DIV, IROp.UDIV, IROp.MOD, IROp.UMOD,
            IROp.SHL, IROp.SHR, IROp.ASR,
            IROp.FADD, IROp.FSUB, IROp.FMUL, IROp.FDIV, IROp.FCMP,
            IROp.CMP, IROp.STORE_8, IROp.STORE_16, IROp.PTR_ADD,
            IROp.MAX, IROp.MIN,
        }

        for instr in instrs:
            if instr.dest in allocator.spills:
                used.add("R10")
            if instr.op in src2_scratch_ops and self._needs_scratch_read(instr.src2, alloc):
                used.add("R10")
            if instr.op in (IROp.MOD, IROp.UMOD):
                used.add("R10")
            if instr.op in (IROp.DIV, IROp.UDIV, IROp.MOD, IROp.UMOD, IROp.PTR_ADD):
                if instr.dest in allocator.spills:
                    used.add("R8")
            if instr.op == IROp.PTR_ADD and max(int(instr.type_size or 1), 1) > 2:
                used.add("R8")
        return used

    def _needs_scratch_read(self, vreg: str | None, alloc: dict[str, str]) -> bool:
        if vreg is None or self._is_physical_reg(vreg):
            return False
        if vreg.startswith("__arg"):
            return int(vreg[5:]) >= 4
        return alloc.get(vreg) == "__spill"

    def _is_physical_reg(self, value: str | None) -> bool:
        return bool(value and value.startswith("R") and value[1:].isdigit())

    def _spill_address_offset(self, allocator: RegisterAllocator, vreg: str) -> int:
        return len(allocator.callee_saved_used) * 2 + allocator.spills[vreg]

    def _load_spill(self, lines: list[str], allocator: RegisterAllocator,
                    vreg: str, scratch: str) -> str:
        offset = self._spill_address_offset(allocator, vreg)
        lines.append(f"    MOV {scratch}, R11")
        if offset:
            lines.append(f"    SUB {scratch}, {scratch}, V{offset}")
        lines.append(f"    MOVM {scratch}, [{scratch}]")
        self._separate_self_addressed_load(lines, scratch)
        return scratch

    def _separate_self_addressed_load(self, lines: list[str], loaded_reg: str) -> None:
        """Avoid consuming MOVM Rx, [Rx] before the CPU has written Rx back."""
        delay_reg = "R10" if loaded_reg == "R12" else "R12"
        lines.append(f"    ADD {delay_reg}, {delay_reg}, V0")

    def _store_spill(self, lines: list[str], allocator: RegisterAllocator,
                     vreg: str, value_reg: str) -> None:
        addr_scratch = "R10" if value_reg != "R10" else "R12"
        offset = self._spill_address_offset(allocator, vreg)
        lines.append(f"    MOV {addr_scratch}, R11")
        if offset:
            lines.append(f"    SUB {addr_scratch}, {addr_scratch}, V{offset}")
        lines.append(f"    SAVEM {value_reg}, [{addr_scratch}]")

    def _read_reg(self, lines: list[str], vreg: str | None,
                  alloc: dict[str, str], allocator: RegisterAllocator,
                  scratch: str = "R12") -> str:
        if vreg is None:
            return "R0"
        if self._is_physical_reg(vreg):
            return vreg
        if vreg.startswith("__arg"):
            idx = int(vreg[5:])
            if idx < 4:
                return ARG_REGS[idx]
            offset = 4 + (idx - 4) * 2
            lines.append(f"    MOV {scratch}, R11")
            lines.append(f"    ADD {scratch}, {scratch}, V{offset}")
            lines.append(f"    MOVM {scratch}, [{scratch}]")
            self._separate_self_addressed_load(lines, scratch)
            return scratch
        if alloc.get(vreg) == "__spill":
            return self._load_spill(lines, allocator, vreg, scratch)
        reg = alloc.get(vreg)
        if reg is None:
            raise CodeGenError(f"virtual register '{vreg}' has no allocation")
        return reg

    def _write_reg(self, vreg: str | None, alloc: dict[str, str],
                   scratch: str = "R12") -> str:
        if vreg is None:
            return "R0"
        if self._is_physical_reg(vreg):
            return vreg
        if vreg.startswith("__arg"):
            idx = int(vreg[5:])
            if idx < 4:
                return ARG_REGS[idx]
            raise CodeGenError(f"cannot write directly to stack argument '{vreg}'")
        if alloc.get(vreg) == "__spill":
            return scratch
        reg = alloc.get(vreg)
        if reg is None:
            raise CodeGenError(f"virtual register '{vreg}' has no allocation")
        return reg

    def _store_dest(self, lines: list[str], vreg: str | None,
                    value_reg: str, alloc: dict[str, str],
                    allocator: RegisterAllocator) -> None:
        if vreg and not self._is_physical_reg(vreg) and alloc.get(vreg) == "__spill":
            self._store_spill(lines, allocator, vreg, value_reg)

    def _emit_arg_setup(self, params: list[IRInstr], arg_count: int,
                        alloc: dict[str, str],
                        allocator: RegisterAllocator) -> list[str]:
        lines: list[str] = []
        by_index: dict[int, IRInstr] = {}
        for param in params:
            idx = int(param.imm if param.imm is not None else 0)
            by_index[idx] = param

        for idx in range(arg_count - 1, 3, -1):
            param = by_index.get(idx)
            if param is None:
                continue
            src = self._read_reg(lines, param.src1, alloc, allocator, "R12")
            lines.append("    SUB SP, SP, V2")
            lines.append(f"    SAVEM {src}, [SP]")

        reg_indices = [idx for idx in range(min(arg_count, 4)) if idx in by_index]
        for idx in reg_indices:
            src = self._read_reg(lines, by_index[idx].src1, alloc, allocator, "R12")
            lines.append("    SUB SP, SP, V2")
            lines.append(f"    SAVEM {src}, [SP]")

        count = len(reg_indices)
        for pos, idx in enumerate(reg_indices):
            offset = 2 * (count - 1 - pos)
            lines.append("    MOV R12, SP")
            if offset:
                lines.append(f"    ADD R12, R12, V{offset}")
            lines.append(f"    MOVM {ARG_REGS[idx]}, [R12]")
        if count:
            lines.append(f"    ADD SP, SP, V{count * 2}")
        return lines

    def _emit_call_with_params(self, instr: IRInstr, params: list[IRInstr],
                               alloc: dict[str, str],
                               allocator: RegisterAllocator,
                               func_name: str, is_leaf: bool) -> list[str]:
        lines = self._emit_arg_setup(params, instr.arg_count, alloc, allocator)

        if instr.op == IROp.CALL:
            lines.append(f"    BL {self.symbols.call(instr.label)}")
            if instr.dest:
                d = self._write_reg(instr.dest, alloc, "R12")
                if d != "R0":
                    lines.append(f"    MOV {d}, R0")
                self._store_dest(lines, instr.dest, d, alloc, allocator)
        elif instr.op == IROp.VCALL:
            slot = instr.imm if instr.imm is not None else 0
            offset = 4 + int(slot) * 2
            lines.append("    MOVM R12, [R0]")
            if offset > 0:
                lines.append(f"    ADD R12, R12, V{offset}")
            lines.append("    MOVM R12, [R12]")
            self._separate_self_addressed_load(lines, "R12")
            lines.append(f"    BL {self.symbols.runtime('__vdispatch')}")
            if instr.dest:
                d = self._write_reg(instr.dest, alloc, "R12")
                if d != "R0":
                    lines.append(f"    MOV {d}, R0")
                self._store_dest(lines, instr.dest, d, alloc, allocator)

        if instr.arg_count > 4:
            extra = (instr.arg_count - 4) * 2
            lines.append(f"    ADD SP, SP, V{extra}")
        return lines

    def _emit_instr(self, instr: IRInstr, alloc: dict[str, str],
                    allocator: RegisterAllocator, func_name: str,
                    is_leaf: bool) -> list[str]:
        lines: list[str] = []

        def reg(vreg: str | None, scratch: str = "R12") -> str:
            return self._read_reg(lines, vreg, alloc, allocator, scratch)

        def dreg(vreg: str | None, scratch: str = "R12") -> str:
            return self._write_reg(vreg, alloc, scratch)

        def store(vreg: str | None, value_reg: str) -> None:
            self._store_dest(lines, vreg, value_reg, alloc, allocator)

        op = instr.op

        if op == IROp.CONST:
            d = dreg(instr.dest)
            raw = int(instr.imm if instr.imm is not None else 0)
            val = raw & 0xFFFF
            if raw < 0 and abs(raw) <= 4095:
                lines.append(f"    MOV {d}, V{abs(raw)}")
                lines.append(f"    RSB {d}, {d}, V0")
            elif val > 4095:
                lines.append(f"    MOV {d}, ={val}")
            else:
                lines.append(f"    MOV {d}, V{val}")
            store(instr.dest, d)

        elif op == IROp.FCONST:
            d = dreg(instr.dest)
            label = self.symbols.data(self._layout.get_float_label(instr.imm))
            lines.append(f"    MOV {d}, ={label}")
            lines.append(f"    MOVM {d}, [{d}]")
            self._separate_self_addressed_load(lines, d)
            store(instr.dest, d)

        elif op == IROp.MOV:
            d = dreg(instr.dest)
            s = reg(instr.src1)
            if d != s:
                lines.append(f"    MOV {d}, {s}")
            store(instr.dest, d)

        elif op == IROp.LOAD_GLOBAL_ADDR:
            d = dreg(instr.dest)
            lines.append(f"    MOV {d}, ={self.symbols.data(instr.label)}")
            store(instr.dest, d)

        elif op == IROp.LOAD_8:
            d = dreg(instr.dest)
            s = reg(instr.src1)
            lines.append(f"    MOV {d}, [{s}]")
            store(instr.dest, d)

        elif op == IROp.LOAD_16:
            d = dreg(instr.dest)
            s = reg(instr.src1)
            lines.append(f"    MOVM {d}, [{s}]")
            if d == s:
                self._separate_self_addressed_load(lines, d)
            store(instr.dest, d)

        elif op == IROp.STORE_8:
            s = reg(instr.src1)
            addr = reg(instr.src2, "R10")
            self._guard_static_store(lines, s, addr, 1)
            lines.append(f"    SAVE {s}, [{addr}]")

        elif op == IROp.STORE_16:
            s = reg(instr.src1)
            addr = reg(instr.src2, "R10")
            self._guard_static_store(lines, s, addr, 2)
            lines.append(f"    SAVEM {s}, [{addr}]")

        elif op == IROp.SIGN_EXTEND_8:
            d = dreg(instr.dest)
            s = reg(instr.src1)
            lines.append(f"    AND {d}, {s}, V255")
            lines.append(f"    CMP {d}, V128")
            lines.append(f"    SUBCS {d}, {d}, V256")
            store(instr.dest, d)

        elif op in (IROp.ADD, IROp.SUB, IROp.AND, IROp.OR, IROp.XOR, IROp.BIC):
            d = dreg(instr.dest)
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            name_map = {IROp.ADD: "ADD", IROp.SUB: "SUB", IROp.AND: "AND",
                       IROp.OR: "ORR", IROp.XOR: "EOR", IROp.BIC: "BIC"}
            lines.append(f"    {name_map[op]} {d}, {s1}, {s2}")
            store(instr.dest, d)

        elif op == IROp.RSB:
            d = dreg(instr.dest)
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            lines.append(f"    RSB {d}, {s1}, {s2}")
            store(instr.dest, d)

        elif op == IROp.MUL:
            d = dreg(instr.dest)
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            lines.append(f"    MUL {d}, {s1}, {s2}")
            store(instr.dest, d)

        elif op == IROp.DIV:
            d = dreg(instr.dest, "R8")
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            # signed division wrapper
            uid = self._next_uid()
            lines.append("    // Signed division")
            lines.append(f"    CMP {s1}, V0")
            lines.append(f"    BMI {self.symbols.local(func_name, ('sdiv_lhs_neg', uid))}")
            lines.append(f"    CMP {s2}, V0")
            lines.append(f"    BMI {self.symbols.local(func_name, ('sdiv_neg', uid))}")
            lines.append(f"    B {self.symbols.local(func_name, ('sdiv_pos', uid))}")
            lines.append(f"{self.symbols.local(func_name, ('sdiv_lhs_neg', uid))}:")
            lines.append(f"    CMP {s2}, V0")
            lines.append(f"    BPL {self.symbols.local(func_name, ('sdiv_neg', uid))}")
            lines.append(f"{self.symbols.local(func_name, ('sdiv_pos', uid))}:")
            lines.append(f"    ABS R12, {s1}")
            lines.append(f"    ABS {d}, {s2}")
            lines.append(f"    DIV {d}, R12, {d}")
            lines.append(f"    B {self.symbols.local(func_name, ('sdiv_done', uid))}")
            lines.append(f"{self.symbols.local(func_name, ('sdiv_neg', uid))}:")
            lines.append(f"    ABS R12, {s1}")
            lines.append(f"    ABS {d}, {s2}")
            lines.append(f"    DIV {d}, R12, {d}")
            lines.append(f"    RSB {d}, {d}, V0")
            lines.append(f"{self.symbols.local(func_name, ('sdiv_done', uid))}:")
            store(instr.dest, d)

        elif op == IROp.UDIV:
            d = dreg(instr.dest, "R8")
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            lines.append(f"    DIV {d}, {s1}, {s2}")
            store(instr.dest, d)

        elif op == IROp.MOD:
            d = dreg(instr.dest, "R8")
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            uid = self._next_uid()
            lines.append("    // Signed modulo")
            lines.append(f"    CMP {s2}, V0")
            lines.append(f"    BEQ {self.symbols.local(func_name, ('smod_zero', uid))}")
            lines.append(f"    CMP {s1}, V0")
            lines.append(f"    BMI {self.symbols.local(func_name, ('smod_lhs_neg', uid))}")
            lines.append(f"    CMP {s2}, V0")
            lines.append(f"    BMI {self.symbols.local(func_name, ('smod_neg', uid))}")
            lines.append(f"    B {self.symbols.local(func_name, ('smod_pos', uid))}")
            lines.append(f"{self.symbols.local(func_name, ('smod_lhs_neg', uid))}:")
            lines.append(f"    CMP {s2}, V0")
            lines.append(f"    BPL {self.symbols.local(func_name, ('smod_neg', uid))}")
            lines.append(f"{self.symbols.local(func_name, ('smod_pos', uid))}:")
            lines.append(f"    ABS R12, {s1}")
            lines.append(f"    ABS {d}, {s2}")
            lines.append(f"    DIV {d}, R12, {d}")
            lines.append(f"    B {self.symbols.local(func_name, ('smod_quotient_done', uid))}")
            lines.append(f"{self.symbols.local(func_name, ('smod_neg', uid))}:")
            lines.append(f"    ABS R12, {s1}")
            lines.append(f"    ABS {d}, {s2}")
            lines.append(f"    DIV {d}, R12, {d}")
            lines.append(f"    RSB {d}, {d}, V0")
            lines.append(f"{self.symbols.local(func_name, ('smod_quotient_done', uid))}:")
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            product = "R10" if s1 == "R12" else "R12"
            lines.append(f"    MUL {product}, {d}, {s2}")
            lines.append(f"    SUB {d}, {s1}, {product}")
            lines.append(f"    B {self.symbols.local(func_name, ('smod_done', uid))}")
            lines.append(f"{self.symbols.local(func_name, ('smod_zero', uid))}:")
            lines.append(f"    MOV {d}, V0")
            lines.append(f"{self.symbols.local(func_name, ('smod_done', uid))}:")
            store(instr.dest, d)

        elif op == IROp.UMOD:
            d = dreg(instr.dest, "R8")
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            uid = self._next_uid()
            lines.append(f"    CMP {s2}, V0")
            lines.append(f"    BEQ {self.symbols.local(func_name, ('umod_zero', uid))}")
            lines.append(f"    DIV {d}, {s1}, {s2}")
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            product = "R10" if s1 == "R12" else "R12"
            lines.append(f"    MUL {product}, {d}, {s2}")
            lines.append(f"    SUB {d}, {s1}, {product}")
            lines.append(f"    B {self.symbols.local(func_name, ('umod_done', uid))}")
            lines.append(f"{self.symbols.local(func_name, ('umod_zero', uid))}:")
            lines.append(f"    MOV {d}, V0")
            lines.append(f"{self.symbols.local(func_name, ('umod_done', uid))}:")
            store(instr.dest, d)

        elif op in (IROp.SHL, IROp.SHR, IROp.ASR):
            d = dreg(instr.dest)
            s1 = reg(instr.src1)
            mnemonic = {IROp.SHL: "LSL", IROp.SHR: "LSR", IROp.ASR: "ASR"}[op]
            if instr.imm is not None:
                amount = int(instr.imm)
                if amount < 0:
                    raise CodeGenError("negative IR shift amount")
                # The 16-bit result saturates at a whole word, not modulo32.
                if amount >= 16:
                    if op == IROp.ASR:
                        lines.append(f"    ASR {d}, {s1}, V15")
                    else:
                        lines.append(f"    MOV {d}, V0")
                else:
                    lines.append(f"    {mnemonic} {d}, {s1}, V{amount}")
            else:
                s2 = reg(instr.src2, "R10")
                lines.extend(self._variable_shift(mnemonic, d, s1, s2))
            store(instr.dest, d)

        elif op == IROp.NEG:
            d = dreg(instr.dest)
            s = reg(instr.src1)
            lines.append(f"    RSB {d}, {s}, V0")
            store(instr.dest, d)

        # floating point
        elif op in (IROp.FADD, IROp.FSUB, IROp.FMUL, IROp.FDIV):
            d = dreg(instr.dest)
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            fp_map = {IROp.FADD: "FADD", IROp.FSUB: "FSUB",
                      IROp.FMUL: "FMUL", IROp.FDIV: "FDIV"}
            lines.append(f"    {fp_map[op]} {d}, {s1}, {s2}")
            store(instr.dest, d)

        elif op == IROp.FCMP:
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            lines.append(f"    FCMP {s1}, {s2}")

        elif op == IROp.FMOV:
            d = dreg(instr.dest)
            s = reg(instr.src1)
            lines.append(f"    FMOV {d}, {s}")
            store(instr.dest, d)

        # comparison
        elif op == IROp.CMP:
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            lines.append(f"    CMP {s1}, {s2}")

        # branches
        elif op == IROp.BRANCH:
            lines.append(f"    B {self.symbols.local(func_name, instr.label)}")

        elif op in (IROp.BRANCH_EQ, IROp.BRANCH_NE, IROp.BRANCH_LT,
                    IROp.BRANCH_GT, IROp.BRANCH_LE, IROp.BRANCH_GE,
                    IROp.BRANCH_MI, IROp.BRANCH_PL,
                    IROp.BRANCH_LO, IROp.BRANCH_HI,
                    IROp.BRANCH_LS, IROp.BRANCH_HS):
            br_map = {
                IROp.BRANCH_EQ: "BEQ", IROp.BRANCH_NE: "BNE",
                IROp.BRANCH_LT: "BLT", IROp.BRANCH_GT: "BGT",
                IROp.BRANCH_LE: "BLE", IROp.BRANCH_GE: "BGE",
                IROp.BRANCH_MI: "BMI", IROp.BRANCH_PL: "BPL",
                IROp.BRANCH_LO: "BCC", IROp.BRANCH_HI: "BHI",
                IROp.BRANCH_LS: "BLS", IROp.BRANCH_HS: "BCS",
            }
            lines.append(f"    {br_map[op]} {self.symbols.local(func_name, instr.label)}")

        # function calls
        elif op == IROp.PARAM:
            s = reg(instr.src1)
            idx = instr.imm if instr.imm is not None else 0
            if idx < 4:
                target = ARG_REGS[int(idx)]
                if s != target:
                    lines.append(f"    MOV {target}, {s}")
            else:
                lines.append(f"    SUB SP, SP, V2")
                lines.append(f"    SAVEM {s}, [SP]")

        elif op == IROp.CALL:
            lines.append(f"    BL {self.symbols.call(instr.label)}")
            if instr.dest:
                d = reg(instr.dest)
                if d != "R0":
                    lines.append(f"    MOV {d}, R0")
            # clean up stack args
            if instr.arg_count > 4:
                extra = (instr.arg_count - 4) * 2
                lines.append(f"    ADD SP, SP, V{extra}")

        elif op == IROp.VCALL:
            # virtual dispatch: load target from vtable
            # always use R0 for vtable lookup: the obj pointer is placed
            # into R0 by PARAM(obj, imm=0) before VCALL. Using
            # reg(instr.src1) would read a potentially clobbered register
            # when 2+ PARAM instructions have shuffled arguments into
            # R1/R2/R3 after the obj->R0 move.
            slot = instr.imm if instr.imm is not None else 0
            # vtable offset: 2 (size) + 2 (OnFree) + slot * 2
            offset = 4 + int(slot) * 2
            lines.append(f"    MOVM R12, [R0]")
            if offset > 0:
                lines.append(f"    ADD R12, R12, V{offset}")
            lines.append(f"    MOVM R12, [R12]")
            self._separate_self_addressed_load(lines, "R12")
            lines.append(f"    BL {self.symbols.runtime('__vdispatch')}")
            if instr.dest:
                d = reg(instr.dest)
                if d != "R0":
                    lines.append(f"    MOV {d}, R0")

        elif op == IROp.RET:
            if instr.src1:
                s = reg(instr.src1)
                if s != "R0":
                    lines.append(f"    MOV R0, {s}")
            epilogue = emit_epilogue(allocator.callee_saved_used, is_leaf)
            lines.extend(epilogue)

        elif op == IROp.PRINT_SYSCALL:
            s = reg(instr.src1)
            if s != "R0":
                lines.append(f"    MOV R0, {s}")
            lines.append(f"    MOV R1, V1")
            lines.append(f"    BL {self.symbols.runtime('__syscall')}")

        elif op == IROp.ASM_INLINE:
            block = self._asm_blocks.get((func_name, id(instr)))
            if block is None:
                block = (func_name, self._next_uid())
            lines.extend(bind_inline_asm(instr.asm_lines, self.symbols, block))

        elif op == IROp.PTR_ADD:
            d = dreg(instr.dest, "R8")
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            elem_size = max(int(instr.type_size or 1), 1)
            if elem_size == 1:
                lines.append(f"    ADD {d}, {s1}, {s2}")
            elif elem_size == 2:
                lines.append(f"    ADD {d}, {s1}, {s2}")
                lines.append(f"    ADD {d}, {d}, {s2}")
            else:
                lines.append(f"    MOV R8, V{elem_size}")
                lines.append(f"    MUL R8, {s2}, R8")
                lines.append(f"    ADD {d}, {s1}, R8")
            store(instr.dest, d)

        elif op == IROp.ABS:
            d = dreg(instr.dest)
            s = reg(instr.src1)
            lines.append(f"    ABS {d}, {s}")
            store(instr.dest, d)

        elif op == IROp.MAX:
            d = dreg(instr.dest)
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            lines.append(f"    MAX {d}, {s1}, {s2}")
            store(instr.dest, d)

        elif op == IROp.MIN:
            d = dreg(instr.dest)
            s1 = reg(instr.src1)
            s2 = reg(instr.src2, "R10")
            lines.append(f"    MIN {d}, {s1}, {s2}")
            store(instr.dest, d)

        else:
            raise CodeGenError(f"unsupported IR op {op.name}")

        return lines

    @staticmethod
    def _variable_shift(mnemonic: str, dest: str, value: str, count: str) -> list[str]:
        """A bounded 16-bit barrel shift built from native immediate shifts.

        Mask selects use arithmetic only: unlike a CMP/branch loop this leaves
        CPSR intact. Save all working GP registers and capture BOTH inputs
        before assigning scratch roles, including input/destination aliases.
        R12 is the emitter's caller-saved result scratch.
        """
        lines = [f"    PUSH R{reg}" for reg in (4, 5, 6, 7)]
        lines.extend([f"    PUSH {value}", f"    PUSH {count}",
                      "    POP R5", "    POP R4"])
        # Any set count bit above bit3 means >=16.  Convert that predicate to
        # an all-ones mask using x|-x, avoiding flag-setting comparisons.
        lines.extend([
            "    LSR R6, R5, V4", "    RSB R7, R6, V0",
            "    ORR R6, R6, R7", "    ASR R6, R6, V15",
        ])
        if mnemonic == "ASR":
            lines.extend(["    ASR R7, R4, V15", "    EOR R7, R7, R4",
                          "    AND R7, R7, R6", "    EOR R4, R4, R7"])
        else:
            lines.append("    BIC R4, R4, R6")
        for index in range(4):
            bit = 1 << index
            lines.append(f"    AND R6, R5, V{bit}")
            if index:
                lines.append(f"    LSR R6, R6, V{index}")
            lines.extend([
                "    RSB R6, R6, V0", f"    {mnemonic} R7, R4, V{bit}",
                "    EOR R7, R7, R4", "    AND R7, R7, R6",
                "    EOR R4, R4, R7",
            ])
        lines.append("    MOV R12, R4")
        lines.extend(f"    POP R{reg}" for reg in (7, 6, 5, 4))
        if dest != "R12":
            lines.append(f"    MOV {dest}, R12")
        return lines
