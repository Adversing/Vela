from __future__ import annotations

from src.errors import CodeGenError
from src.ir.instructions import IROp, IRInstr
from src.ir.virtual_register import VirtualRegisterAllocator
from src.parser.ast_nodes import *
from src.semantic.inheritance import DESTROY_METHOD, DESTROY_SLOT
from src.semantic.type_checker import (
    CAST_KEY, FREE_KEY, INIT_KEY, PRINT_KEY, SIZEOF_KEY, STRING_KEY, STRING_TEXT_FIELD, TypeChecker,
)
from src.semantic.types import (
    BoolType, ClassType, FloatType, IntType, PtrType_, RefType, SelfType, TypeDeclType, VelaType, VoidType,
    U0, substitute_self,
)

# Print's syscalls: the 16-bit value, and the zero-terminated text of a String.
PRINT_VALUE_SYSCALL = 1
PRINT_TEXT_SYSCALL = 2
# The routine that builds the object globals before main.
GLOBALS_INIT = "__init_globals"


class IRBuilder:
    """Lowers a type-checked AST into a list of IR instructions per function.

    Objects live by value. An object-typed expression lowers to the address of
    its object: a frame slot (FRAME_ADDR) for locals and temporaries, the data
    label of a global, the field inside its container. A by-value object
    argument is a slot the caller fills and the callee owns and destroys; a
    by-value object result is written to a destination slot the caller passes
    as a hidden argument, right after `self` for a method.
    """

    def __init__(self, checker: TypeChecker) -> None:
        self._tc = checker
        self._vr = VirtualRegisterAllocator()
        self._uid = 0
        self._instrs: list[IRInstr] = []
        self._func_ir: dict[str, list[IRInstr]] = {}
        self._locals: dict[str, str] = {}
        self._class: ClassType | None = None
        self._self: str | None = None
        self._ret_dest: str | None = None
        self._return_type: VelaType = U0
        # Objects owned by each open scope, destroyed in reverse order at its end.
        self._scopes: list[list[tuple[str, ClassType]]] = []
        # Temporaries of the current statement, destroyed when it ends.
        self._temps: list[tuple[str, ClassType]] = []
        self._decls: dict[str, FunctionDecl] = {}

    # ----------------------------------------------------------------- driver

    def build(self, program: Program) -> dict[str, list[IRInstr]]:
        """Lower every function and concrete class the checker accepted (``program`` is its entry file)."""
        classes = [(decl, self._tc.class_types[key]) for key, decl in self._tc.class_decls.items()
                   if key in self._tc.vtables]
        for fn in self._tc.functions:
            self._decls[fn.key] = fn
        for decl, _ in classes:
            for fn in (*decl.methods, decl.on_alloc, decl.on_free):
                if fn is not None:
                    self._decls[fn.key] = fn
        for fn in self._tc.functions:
            self._build_function(fn, None)
        for decl, ct in classes:
            for fn in (decl.on_alloc, decl.on_free, *decl.methods):
                if fn is not None:
                    self._build_function(fn, ct)
            if self._tc.vtables[ct.name].destroy is not None:
                self._build_destroy(decl, ct)
        if self._tc.object_globals:
            self._build_globals_init()
        return self._func_ir

    def _begin(self, label: str, ct: ClassType | None) -> None:
        self._vr.reset()
        self._instrs = [IRInstr(op=IROp.LABEL, label=label)]
        self._locals = {}
        self._class = ct
        self._self = None
        self._ret_dest = None
        self._return_type = U0
        self._scopes = [[]]
        self._temps = []

    def _finish(self, label: str) -> None:
        if not self._terminated():
            self._destroy_all()
            self._emit(IRInstr(op=IROp.RET))
        self._func_ir[label] = self._instrs

    def _build_function(self, fn: FunctionDecl, ct: ClassType | None) -> None:
        if not fn.has_body or fn.is_skeleton:
            return
        self._begin(fn.key, ct)
        ret, params = self._tc.signature(fn)
        self._return_type = self._concrete(ret)
        index = 0
        if ct is not None and "static" not in fn.tags:
            self._self = self._incoming(index)
            index += 1
        if isinstance(self._return_type, ClassType):
            self._ret_dest = self._incoming(index)
            index += 1
        for param, pty in zip(fn.params, params):
            ty = self._concrete(pty)
            value = self._incoming(index)
            index += 1
            if isinstance(ty, ClassType):
                self._own(value, ty)
            else:
                coerced = self._coerce(value, ty)
                if coerced != value:
                    self._emit(IRInstr(op=IROp.MOV, dest=value, src1=coerced))
            self._locals[param.name] = value
        decl = self._tc.class_decls.get(ct.name) if ct is not None else None
        if decl is not None and fn is decl.on_alloc:
            # The parent's effective OnAlloc runs first, after its initializer arguments.
            parent = ct.parent.name if ct.parent is not None else None
            owner = self._tc.effective_on_alloc(parent)
            if owner is not None:
                args = fn.base_init.args if fn.base_init is not None else []
                values = self._build_args(args, self._tc.signature(owner.on_alloc)[1])
                self._emit_on_alloc_call(parent, self._self, values)
                self._flush_temps()
        for stmt in fn.body:
            self._build_stmt(stmt)
        self._finish(fn.key)

    def _incoming(self, index: int) -> str:
        value = self._tmp()
        self._emit(IRInstr(op=IROp.MOV, dest=value, src1=f"__arg{index}"))
        return value

    def _build_destroy(self, decl: ClassDecl, ct: ClassType) -> None:
        """`{class}.__destroy`: its OnFree, its own object fields in reverse, then its parent's destruction."""
        label = f"{ct.name}.{DESTROY_METHOD}"
        self._begin(label, ct)
        obj = self._incoming(0)
        if decl.on_free is not None:
            self._call(decl.on_free.key, [obj])
        parent = ct.parent
        inherited = len(parent.fields) if parent is not None else 0
        for name, fty in reversed(ct.fields[inherited:]):
            if isinstance(fty, ClassType) and self._tc.is_destructible(fty):
                self._destroy(self._offset_addr(obj, ct.offsets[name]), fty)
        if parent is not None and self._tc.is_destructible(parent):
            self._destroy(obj, parent)
        self._emit(IRInstr(op=IROp.RET))
        self._func_ir[label] = self._instrs

    def _build_globals_init(self) -> None:
        """Build the object globals, in the order the checker chose, before main runs."""
        self._begin(GLOBALS_INIT, None)
        globals_by_key = {key: (ty, init) for key, ty, init in self._tc.globals}
        for key in self._tc.object_globals:
            ty, init = globals_by_key[key]
            addr = self._tmp()
            self._emit(IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest=addr, label=key))
            if init is None:
                self._init_state(ty, addr)
            else:
                self._build_object_into(init, addr, ty)
            self._flush_temps()
        self._emit(IRInstr(op=IROp.RET))
        self._func_ir[GLOBALS_INIT] = self._instrs

    # ---------------------------------------------------------------- helpers

    def _next_uid(self) -> int:
        self._uid += 1
        return self._uid

    def _tmp(self) -> str:
        return self._vr.next()

    def _emit(self, instr: IRInstr) -> None:
        self._instrs.append(instr)

    def _const(self, value: int) -> str:
        reg = self._tmp()
        self._emit(IRInstr(op=IROp.CONST, dest=reg, imm=value))
        return reg

    def _terminated(self) -> bool:
        return bool(self._instrs) and self._instrs[-1].op == IROp.RET

    def _concrete(self, ty: VelaType | None) -> VelaType:
        """``ty`` with `Self` replaced by the class whose method is being built."""
        if ty is None:
            return U0
        return substitute_self(ty, self._class) if self._class is not None else ty

    def _size(self, ty: VelaType) -> int:
        return self._tc.value_size(ty)

    def _call(self, label: str, args: list[str], dest: str | None = None) -> None:
        for index, arg in enumerate(args):
            self._emit(IRInstr(op=IROp.PARAM, src1=arg, imm=index))
        self._emit(IRInstr(op=IROp.CALL, dest=dest, label=label, arg_count=len(args)))

    def _offset_addr(self, base: str, offset: int) -> str:
        if offset == 0:
            return base
        addr = self._tmp()
        self._emit(IRInstr(op=IROp.ADD, dest=addr, src1=base, src2=self._const(offset)))
        return addr

    def _load(self, addr: str, ty: VelaType) -> str:
        reg = self._tmp()
        if self._size(ty) == 1:
            self._emit(IRInstr(op=IROp.LOAD_8, dest=reg, src1=addr, type_size=1))
            if isinstance(ty, IntType) and ty.signed:
                self._emit(IRInstr(op=IROp.SIGN_EXTEND_8, dest=reg, src1=reg))
        else:
            self._emit(IRInstr(op=IROp.LOAD_16, dest=reg, src1=addr, type_size=2))
        return reg

    def _store(self, value: str, addr: str, ty: VelaType) -> None:
        if self._size(ty) == 1:
            self._emit(IRInstr(op=IROp.STORE_8, src1=value, src2=addr, type_size=1))
        else:
            self._emit(IRInstr(op=IROp.STORE_16, src1=value, src2=addr, type_size=2))

    def _coerce(self, value: str, ty: VelaType | None) -> str:
        """Normalize a register holding a value of a narrower integer type."""
        if not isinstance(ty, IntType) or ty.bits != 8:
            return value
        truncated = self._tmp()
        self._emit(IRInstr(op=IROp.AND, dest=truncated, src1=value, src2=self._const(0xFF)))
        if ty.signed:
            self._emit(IRInstr(op=IROp.SIGN_EXTEND_8, dest=truncated, src1=truncated))
        return truncated

    # ---------------------------------------------------------------- objects

    def _frame(self, ct: ClassType) -> str:
        slot = self._tmp()
        self._emit(IRInstr(op=IROp.FRAME_ADDR, dest=slot, imm=self._size(ct)))
        return slot

    def _temp(self, ct: ClassType) -> str:
        """A frame slot for a temporary object, destroyed at the end of the statement."""
        slot = self._frame(ct)
        if self._tc.is_destructible(ct):
            self._temps.append((slot, ct))
        return slot

    def _own(self, addr: str, ct: ClassType) -> None:
        if self._tc.is_destructible(ct):
            self._scopes[-1].append((addr, ct))

    def _destroy(self, addr: str, ct: ClassType) -> None:
        self._call(f"{ct.name}.{DESTROY_METHOD}", [addr])

    def _destroy_virtual(self, addr: str, static: ClassType | TypeDeclType) -> None:
        """Destroy the object at ``addr`` as its dynamic class, through the vtable's destruction slot."""
        self._emit(IRInstr(op=IROp.PARAM, src1=addr, imm=0))
        self._emit(IRInstr(op=IROp.VCALL, dest=self._tmp(), src1=addr, label=DESTROY_METHOD,
                           imm=DESTROY_SLOT, arg_count=1, receiver_class=static.name))

    def _is_exact(self, place: Expr) -> bool:
        """Whether the object in ``place`` has exactly its static class: all but `p[i]` through a Ptr or Ref."""
        return not (isinstance(place, IndexExpr)
                    and isinstance(self._concrete(place.obj.inferred_type), (PtrType_, RefType)))

    def _destroy_all(self, skip: str | None = None) -> None:
        for scope in reversed(self._scopes):
            for addr, ct in reversed(scope):
                if addr != skip:
                    self._destroy(addr, ct)

    def _flush_temps(self) -> None:
        temps, self._temps = self._temps, []
        for addr, ct in reversed(temps):
            self._destroy(addr, ct)

    def _vtable(self, ct: ClassType) -> str:
        reg = self._tmp()
        self._emit(IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest=reg, label=f"__vtable_{ct.name}"))
        return reg

    def _init_state(self, ct: ClassType, addr: str) -> None:
        """The zero state: the vtables of the object and of its object fields, every other field zero."""
        self._emit(IRInstr(op=IROp.STORE_16, src1=self._vtable(ct), src2=addr))
        zero: str | None = None
        for name, fty in ct.fields:
            field_addr = self._offset_addr(addr, ct.offsets[name])
            if isinstance(fty, ClassType):
                self._init_state(fty, field_addr)
                continue
            if zero is None:
                zero = self._const(0)
            self._store(zero, field_addr, fty)

    def _copy(self, ct: ClassType, src: str, dest: str) -> None:
        """Copy (or move) an object of the exact class ``ct``: its vtable, then field by field."""
        self._emit(IRInstr(op=IROp.STORE_16, src1=self._vtable(ct), src2=dest))
        for name, fty in ct.fields:
            offset = ct.offsets[name]
            src_field = self._offset_addr(src, offset)
            dest_field = self._offset_addr(dest, offset)
            if isinstance(fty, ClassType):
                self._copy(fty, src_field, dest_field)
            else:
                self._store(self._load(src_field, fty), dest_field, fty)

    def _construct_at(self, ct: ClassType, addr: str, values: list[str]) -> None:
        self._init_state(ct, addr)
        self._emit_on_alloc_call(ct.name, addr, values)

    def _emit_on_alloc_call(self, class_key: str | None, obj: str, values: list[str]) -> None:
        """Call the effective OnAlloc of ``class_key`` on ``obj`` unless it does nothing."""
        owner = self._tc.effective_on_alloc(class_key)
        if owner is None or self._on_alloc_is_noop(owner):
            return
        self._call(owner.on_alloc.key, [obj, *values])

    def _on_alloc_is_noop(self, owner: ClassDecl) -> bool:
        """An empty OnAlloc that owns no object parameter and whose parent chain is empty does nothing."""
        on_alloc = owner.on_alloc
        if on_alloc.body or (on_alloc.base_init is not None and on_alloc.base_init.args):
            return False
        if any(self._tc.is_destructible(ty) for ty in self._tc.signature(on_alloc)[1]):
            return False
        parent = self._tc.effective_on_alloc(self._tc.class_parent(owner))
        return parent is None or self._on_alloc_is_noop(parent)

    def _is_temporary(self, expr: Expr) -> bool:
        return isinstance(expr, (CallExpr, MethodCallExpr))

    def _build_object_into(self, expr: Expr, dest: str, ct: ClassType) -> None:
        """Initialize the raw memory at ``dest`` with the ``ct`` object ``expr`` gives.

        A temporary is built in place, a place is copied, another value is autoboxed.
        """
        actual = self._concrete(expr.inferred_type)
        if not isinstance(actual, ClassType):
            owner = self._tc.effective_on_alloc(ct.name)
            value = self._build_value(expr, self._tc.signature(owner.on_alloc)[1][0])
            self._construct_at(ct, dest, [value])
        elif isinstance(expr, CallExpr):
            self._build_call(expr, dest)
        elif isinstance(expr, MethodCallExpr):
            self._build_method_call(expr, dest)
        else:
            self._copy(ct, self._build_expr(expr), dest)

    def _build_value(self, expr: Expr, ty: VelaType) -> str:
        """A non-object value of type ``ty``."""
        return self._coerce(self._build_expr(expr), ty)

    def _build_argument(self, expr: Expr, ty: VelaType) -> str:
        """A by-value object argument is a fresh slot the callee owns; other values pass in a register."""
        ty = self._concrete(ty)
        if isinstance(ty, ClassType):
            slot = self._frame(ty)
            self._build_object_into(expr, slot, ty)
            return slot
        return self._build_value(expr, ty)

    def _build_args(self, args: list[Argument], types: list[VelaType]) -> list[str]:
        """Evaluate ``args`` in source order; the values come back in parameter order."""
        values: list[str] = [""] * len(types)
        for arg in args:
            values[arg.param_index] = self._build_argument(arg.value, types[arg.param_index])
        return values

    # ------------------------------------------------------------- statements

    def _build_stmt(self, stmt: Stmt) -> None:
        if isinstance(stmt, VarDecl):
            self._build_var_decl(stmt)
        elif isinstance(stmt, Assignment):
            self._build_assignment(stmt)
        elif isinstance(stmt, ReturnStmt):
            self._build_return(stmt)
        elif isinstance(stmt, IfStmt):
            self._build_if(stmt)
        elif isinstance(stmt, ForStmt):
            self._build_for(stmt)
        elif isinstance(stmt, WhileStmt):
            self._build_while(stmt)
        elif isinstance(stmt, ExprStmt):
            if stmt.expr:
                self._build_expr(stmt.expr)
        elif isinstance(stmt, AsmBlock):
            self._build_asm(stmt)
        else:
            raise CodeGenError(f"unsupported statement node {type(stmt).__name__}")
        self._flush_temps()

    def _build_var_decl(self, stmt: VarDecl) -> None:
        ty = self._concrete(stmt.resolved_type)
        if isinstance(ty, ClassType):
            slot = self._frame(ty)
            if stmt.initializer is not None:
                self._build_object_into(stmt.initializer, slot, ty)
            else:
                self._init_state(ty, slot)
            self._own(slot, ty)
            # An initializer still sees the enclosing binding when the name shadows it.
            self._locals[stmt.name] = slot
            return
        local = self._tmp()
        if stmt.initializer is not None:
            self._emit(IRInstr(op=IROp.MOV, dest=local, src1=self._build_value(stmt.initializer, ty)))
        else:
            self._emit(IRInstr(op=IROp.CONST, dest=local, imm=0))
        self._locals[stmt.name] = local

    def _build_assignment(self, stmt: Assignment) -> None:
        target = stmt.target
        ty = self._concrete(target.inferred_type)
        if isinstance(ty, ClassType):
            self._assign_object(target, stmt.value, ty)
            return
        value = self._build_value(stmt.value, ty)
        if isinstance(target, IdentifierExpr) and target.ref_kind in {"local", "param"}:
            local = self._locals[target.name]
            if stmt.op != "=":
                value = self._apply_compound_op(stmt.op, local, value, ty)
            self._emit(IRInstr(op=IROp.MOV, dest=local, src1=self._coerce(value, ty)))
            return
        addr = self._place_addr(target)
        if stmt.op != "=":
            value = self._apply_compound_op(stmt.op, self._load(addr, ty), value, ty)
        self._store(value, addr, ty)

    def _assign_object(self, target: Expr, value: Expr, ct: ClassType) -> None:
        """Destroy the object in the place, then copy or move the new one into it.

        Through `p[i]` the object there may be of a subclass: it is destroyed as its dynamic class.
        A copyable class destroys nothing, so `p[i]` may still fill `Malloc` memory with one.
        """
        destructible = self._tc.is_destructible(ct)
        if not destructible and not self._is_temporary(value) and isinstance(
                self._concrete(value.inferred_type), ClassType):
            source = self._build_expr(value)
            self._copy(ct, source, self._place_addr(target))
            return
        # The new object is complete before the place changes, even when it reads the place.
        staged = self._frame(ct)
        self._build_object_into(value, staged, ct)
        addr = self._place_addr(target)
        if destructible and self._is_exact(target):
            self._destroy(addr, ct)
        elif destructible:
            self._destroy_virtual(addr, ct)
        self._copy(ct, staged, addr)

    def _apply_compound_op(self, op: str, lhs: str, rhs: str, ty: VelaType) -> str:
        result = self._tmp()
        if isinstance(ty, FloatType):
            ir_op = {"+=": IROp.FADD, "-=": IROp.FSUB, "*=": IROp.FMUL, "/=": IROp.FDIV}[op]
        else:
            ir_op = {"+=": IROp.ADD, "-=": IROp.SUB, "*=": IROp.MUL, "/=": self._division_op(ty)}[op]
        self._emit(IRInstr(op=ir_op, dest=result, src1=lhs, src2=rhs))
        return self._coerce(result, ty)

    @staticmethod
    def _division_op(ty: VelaType | None) -> IROp:
        return IROp.UDIV if isinstance(ty, IntType) and not ty.signed else IROp.DIV

    @staticmethod
    def _modulo_op(ty: VelaType | None) -> IROp:
        return IROp.UMOD if isinstance(ty, IntType) and not ty.signed else IROp.MOD

    def _build_return(self, stmt: ReturnStmt) -> None:
        value = stmt.value
        if value is None:
            self._destroy_all()
            self._emit(IRInstr(op=IROp.RET))
            return
        ret = self._return_type
        if isinstance(ret, ClassType):
            moved = None
            if (isinstance(value, IdentifierExpr) and value.ref_kind in {"local", "param"}
                    and isinstance(self._concrete(value.inferred_type), ClassType)):
                # `ret` of a local or by-value parameter moves it: it is not destroyed.
                moved = self._locals[value.name]
                self._copy(ret, moved, self._ret_dest)
            else:
                self._build_object_into(value, self._ret_dest, ret)
            self._flush_temps()
            self._destroy_all(skip=moved)
            self._emit(IRInstr(op=IROp.RET, src1=self._ret_dest))
            return
        result = self._build_value(value, ret)
        self._flush_temps()
        self._destroy_all()
        self._emit(IRInstr(op=IROp.RET, src1=result))

    def _build_if(self, stmt: IfStmt) -> None:
        uid = self._next_uid()
        else_label = f"__if_{uid}_else"
        end_label = f"__if_{uid}_end"
        self._build_branch(stmt.condition, else_label)
        self._build_scoped_statements(stmt.then_body)
        if stmt.else_body:
            self._emit(IRInstr(op=IROp.BRANCH, label=end_label))
        self._emit(IRInstr(op=IROp.LABEL, label=else_label))
        if stmt.else_body:
            self._build_scoped_statements(stmt.else_body)
            self._emit(IRInstr(op=IROp.LABEL, label=end_label))

    def _build_for(self, stmt: ForStmt) -> None:
        saved = dict(self._locals)
        uid = self._next_uid()
        cond_label = f"__for_{uid}_cond"
        end_label = f"__for_{uid}_end"
        self._scopes.append([])
        try:
            if stmt.init:
                self._build_stmt(stmt.init)
            self._emit(IRInstr(op=IROp.LABEL, label=cond_label))
            if stmt.condition:
                self._build_branch(stmt.condition, end_label)
            self._build_scoped_statements(stmt.body)
            if stmt.update:
                self._build_stmt(stmt.update)
            self._emit(IRInstr(op=IROp.BRANCH, label=cond_label))
            self._emit(IRInstr(op=IROp.LABEL, label=end_label))
        finally:
            self._pop_scope()
            self._locals = saved

    def _build_while(self, stmt: WhileStmt) -> None:
        uid = self._next_uid()
        cond_label = f"__while_{uid}_cond"
        end_label = f"__while_{uid}_end"
        self._emit(IRInstr(op=IROp.LABEL, label=cond_label))
        self._build_branch(stmt.condition, end_label)
        self._build_scoped_statements(stmt.body)
        self._emit(IRInstr(op=IROp.BRANCH, label=cond_label))
        self._emit(IRInstr(op=IROp.LABEL, label=end_label))

    def _build_scoped_statements(self, statements: list[Stmt]) -> None:
        saved = dict(self._locals)
        self._scopes.append([])
        try:
            for statement in statements:
                self._build_stmt(statement)
        finally:
            self._pop_scope()
            self._locals = saved

    def _pop_scope(self) -> None:
        owned = self._scopes.pop()
        if not self._terminated():
            for addr, ct in reversed(owned):
                self._destroy(addr, ct)

    # ------------------------------------------------------------- conditions

    def _build_branch(self, expr: Expr, false_label: str) -> None:
        """Branch to ``false_label`` unless the B8 ``expr`` holds; its temporaries end first."""
        if not self._makes_temporaries(expr):
            self._build_condition(expr, false_label)
            return
        value = self._build_expr(expr)
        self._flush_temps()
        self._emit(IRInstr(op=IROp.CMP, src1=value, src2=self._const(0)))
        self._emit(IRInstr(op=IROp.BRANCH_EQ, label=false_label))

    def _build_operand_branch(self, expr: Expr, false_label: str) -> None:
        """`_build_branch` for an operand that may not run: its temporaries end on its own path."""
        saved, self._temps = self._temps, []
        self._build_branch(expr, false_label)
        self._temps = saved

    def _makes_temporaries(self, node: object) -> bool:
        if isinstance(node, (CallExpr, MethodCallExpr)):
            ty = self._concrete(node.inferred_type)
            if isinstance(ty, ClassType) and self._tc.is_destructible(ty):
                return True
        if isinstance(node, (Expr, Argument)):
            return any(self._makes_temporaries(child) for child in vars(node).values())
        if isinstance(node, list):
            return any(self._makes_temporaries(child) for child in node)
        return False

    def _build_condition(self, expr: Expr, false_label: str) -> None:
        """Emit compares and branches that reach ``false_label`` when the B8 ``expr`` is false."""
        if isinstance(expr, BoolLiteral):
            if not expr.value:
                self._emit(IRInstr(op=IROp.BRANCH, label=false_label))
            return
        if isinstance(expr, BinaryExpr):
            if expr.op == "&&":
                self._build_condition(expr.left, false_label)
                self._build_operand_branch(expr.right, false_label)
                return
            if expr.op == "||":
                right_label = f"__or_{self._next_uid()}_true"
                self._build_condition_true(expr.left, right_label)
                self._build_operand_branch(expr.right, false_label)
                self._emit(IRInstr(op=IROp.LABEL, label=right_label))
                return
            if expr.op in ("==", "!=") and isinstance(self._concrete(expr.left.inferred_type), ClassType):
                self._build_object_equality(expr, false_label)
                return
            if expr.op in ("==", "!=", "<", ">", "<=", ">="):
                unsigned = self._emit_compare(expr)
                self._emit(IRInstr(op=self._comparison_branch(expr.op, unsigned=unsigned, invert=True),
                                   label=false_label))
                return
        if isinstance(expr, UnaryExpr) and expr.op == "!":
            true_label = f"__not_{self._next_uid()}_true"
            self._build_condition(expr.operand, true_label)
            self._emit(IRInstr(op=IROp.BRANCH, label=false_label))
            self._emit(IRInstr(op=IROp.LABEL, label=true_label))
            return
        value = self._build_expr(expr)
        self._emit(IRInstr(op=IROp.CMP, src1=value, src2=self._const(0)))
        self._emit(IRInstr(op=IROp.BRANCH_EQ, label=false_label))

    def _build_object_equality(self, expr: BinaryExpr, false_label: str) -> None:
        """`==` or `!=` between objects of one class, which a type parameter stands for: field by field."""
        ct = self._concrete(expr.left.inferred_type)
        left = self._build_expr(expr.left)
        right = self._build_expr(expr.right)
        differ = false_label if expr.op == "==" else f"__neq_{self._next_uid()}_true"
        for addr_left, addr_right, ty in self._leaf_fields(ct, left, right):
            self._emit(IRInstr(op=IROp.CMP, src1=self._load(addr_left, ty), src2=self._load(addr_right, ty)))
            self._emit(IRInstr(op=IROp.BRANCH_NE, label=differ))
        if expr.op == "!=":
            self._emit(IRInstr(op=IROp.BRANCH, label=false_label))
            self._emit(IRInstr(op=IROp.LABEL, label=differ))

    def _leaf_fields(self, ct: ClassType, left: str, right: str) -> list[tuple[str, str, VelaType]]:
        leaves: list[tuple[str, str, VelaType]] = []
        for name, fty in ct.fields:
            offset = ct.offsets[name]
            field_left, field_right = self._offset_addr(left, offset), self._offset_addr(right, offset)
            if isinstance(fty, ClassType):
                leaves.extend(self._leaf_fields(fty, field_left, field_right))
            else:
                leaves.append((field_left, field_right, fty))
        return leaves

    def _build_condition_true(self, expr: Expr, true_label: str) -> None:
        """Branch to ``true_label`` when ``expr`` holds; used for `||` short-circuit."""
        skip = f"__or_skip_{self._next_uid()}"
        self._build_condition(expr, skip)
        self._emit(IRInstr(op=IROp.BRANCH, label=true_label))
        self._emit(IRInstr(op=IROp.LABEL, label=skip))

    def _emit_compare(self, expr: BinaryExpr) -> bool:
        """CMP or FCMP of the operands; whether the ordered branch must be unsigned."""
        left = self._build_expr(expr.left)
        right = self._build_expr(expr.right)
        is_float = (isinstance(expr.left.inferred_type, FloatType)
                    or isinstance(expr.right.inferred_type, FloatType))
        self._emit(IRInstr(op=IROp.FCMP if is_float else IROp.CMP, src1=left, src2=right))
        return not is_float and self._comparison_uses_unsigned(expr)

    def _comparison_uses_unsigned(self, expr: BinaryExpr) -> bool:
        """Return True when integer comparison should use unsigned CPU flags."""
        if expr.op not in ("<", ">", "<=", ">="):
            return False

        def unsigned_type(node: Expr) -> bool:
            ty = node.inferred_type
            return isinstance(ty, IntType) and not ty.signed

        def signed_non_literal(node: Expr) -> bool:
            ty = node.inferred_type
            return isinstance(ty, IntType) and ty.signed and not isinstance(node, IntLiteral)

        return ((unsigned_type(expr.left) or unsigned_type(expr.right))
                and not signed_non_literal(expr.left) and not signed_non_literal(expr.right))

    @staticmethod
    def _comparison_branch(op: str, *, unsigned: bool, invert: bool) -> IROp:
        if unsigned:
            true_map = {"==": IROp.BRANCH_EQ, "!=": IROp.BRANCH_NE, "<": IROp.BRANCH_LO,
                        ">": IROp.BRANCH_HI, "<=": IROp.BRANCH_LS, ">=": IROp.BRANCH_HS}
            false_map = {"==": IROp.BRANCH_NE, "!=": IROp.BRANCH_EQ, "<": IROp.BRANCH_HS,
                         ">": IROp.BRANCH_LS, "<=": IROp.BRANCH_HI, ">=": IROp.BRANCH_LO}
        else:
            true_map = {"==": IROp.BRANCH_EQ, "!=": IROp.BRANCH_NE, "<": IROp.BRANCH_LT,
                        ">": IROp.BRANCH_GT, "<=": IROp.BRANCH_LE, ">=": IROp.BRANCH_GE}
            false_map = {"==": IROp.BRANCH_NE, "!=": IROp.BRANCH_EQ, "<": IROp.BRANCH_GE,
                         ">": IROp.BRANCH_LE, "<=": IROp.BRANCH_GT, ">=": IROp.BRANCH_LT}
        return (false_map if invert else true_map)[op]

    def _materialize(self, build_false_branch) -> str:
        """A B8 register: 1 unless ``build_false_branch(false_label)`` reaches the label, then 0."""
        uid = self._next_uid()
        false_label = f"__b8_{uid}_false"
        end_label = f"__b8_{uid}_end"
        result = self._tmp()
        build_false_branch(false_label)
        self._emit(IRInstr(op=IROp.CONST, dest=result, imm=1))
        self._emit(IRInstr(op=IROp.BRANCH, label=end_label))
        self._emit(IRInstr(op=IROp.LABEL, label=false_label))
        self._emit(IRInstr(op=IROp.CONST, dest=result, imm=0))
        self._emit(IRInstr(op=IROp.LABEL, label=end_label))
        return result

    # ------------------------------------------------------------------- ASM

    def _build_asm(self, stmt: AsmBlock) -> None:
        for binding in stmt.inputs:
            self._emit(IRInstr(op=IROp.MOV, dest=binding.register, src1=self._load_asm_binding(binding)))
        self._emit(IRInstr(op=IROp.ASM_INLINE, asm_lines=stmt.body, asm_names=stmt.names))
        for binding in stmt.outputs:
            self._store_asm_binding(binding, binding.register)

    def _asm_place(self, binding: AsmBinding) -> tuple[str | None, str | None, VelaType]:
        """(local register, memory address, type) of the variable an ASM binding names."""
        name = binding.variable
        if name in self._locals:
            return self._locals[name], None, U0
        if name == "self" and self._self is not None:
            return self._self, None, U0
        if binding.key is not None:
            ty = next(ty for key, ty, _ in self._tc.globals if key == binding.key)
            addr = self._tmp()
            self._emit(IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest=addr, label=binding.key))
            return None, addr, ty
        ct = self._class
        if ct is None or name not in ct.offsets:
            raise CodeGenError(f"ASM binding '{name}' names no variable")
        fty = dict(ct.fields)[name]
        return None, self._offset_addr(self._self, ct.offsets[name]), fty

    def _load_asm_binding(self, binding: AsmBinding) -> str:
        local, addr, ty = self._asm_place(binding)
        return local if local is not None else self._load(addr, ty)

    def _store_asm_binding(self, binding: AsmBinding, src: str) -> None:
        local, addr, ty = self._asm_place(binding)
        if local is not None:
            self._emit(IRInstr(op=IROp.MOV, dest=local, src1=src))
        else:
            self._store(src, addr, ty)

    # ------------------------------------------------------------ expressions

    def _build_expr(self, expr: Expr, dest: str | None = None) -> str:
        """The value of ``expr``; for an object, its address."""
        if isinstance(expr, (IntLiteral, CharLiteral, NullLiteral, BoolLiteral)):
            value = (ord(expr.value) if isinstance(expr, CharLiteral) else 0 if isinstance(expr, NullLiteral)
                     else int(expr.value))
            return self._const(value)
        if isinstance(expr, FloatLiteral):
            reg = self._tmp()
            self._emit(IRInstr(op=IROp.FCONST, dest=reg, imm=expr.value))
            return reg
        if isinstance(expr, StringLiteral):
            reg = self._tmp()
            self._emit(IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest=reg, label=self._tc.string_labels[expr.value]))
            return reg
        if isinstance(expr, IdentifierExpr):
            return self._build_identifier(expr)
        if isinstance(expr, BinaryExpr):
            return self._build_binary(expr)
        if isinstance(expr, UnaryExpr):
            return self._build_unary(expr)
        if isinstance(expr, CallExpr):
            return self._build_call(expr, dest)
        if isinstance(expr, MethodCallExpr):
            return self._build_method_call(expr, dest)
        if isinstance(expr, (FieldAccessExpr, IndexExpr)):
            addr = self._place_addr(expr)
            ty = self._concrete(expr.inferred_type)
            return addr if isinstance(ty, ClassType) else self._load(addr, ty)
        if isinstance(expr, DerefExpr):
            addr = self._build_expr(expr.operand)
            ty = self._concrete(expr.inferred_type)
            return addr if isinstance(ty, ClassType) else self._load(addr, ty)
        if isinstance(expr, AddressOfExpr):
            return self._place_addr(expr.operand)
        if isinstance(expr, MultiDispatchExpr):
            return self._build_multi_dispatch(expr)
        raise CodeGenError(f"unsupported expression node {type(expr).__name__}")

    def _build_identifier(self, expr: IdentifierExpr) -> str:
        kind = expr.ref_kind
        if kind in {"local", "param"}:
            return self._locals[expr.name]
        if kind == "self":
            return self._self
        if expr.inferred_type is None:
            raise CodeGenError(f"global variable '{expr.name}' has no type information")
        ty = self._concrete(expr.inferred_type)
        addr = self._place_addr(expr)
        return addr if isinstance(ty, ClassType) else self._load(addr, ty)

    def _place_addr(self, expr: Expr) -> str:
        """The address of the place ``expr`` names: a field, element, global, dereference or local object."""
        if isinstance(expr, IdentifierExpr):
            if expr.ref_kind == "global":
                addr = self._tmp()
                self._emit(IRInstr(op=IROp.LOAD_GLOBAL_ADDR, dest=addr, label=expr.key))
                return addr
            if expr.ref_kind == "field":
                return self._offset_addr(self._self, self._field_offset(self._class, expr.name))
            if expr.ref_kind in {"local", "param"}:
                if isinstance(self._concrete(expr.inferred_type), ClassType):
                    return self._locals[expr.name]
                # A primitive local lives in a register, even when it shadows a field.
                raise CodeGenError(f"cannot take address of local '{expr.name}'")
            raise CodeGenError(f"'{expr.name}' has no address")
        if isinstance(expr, FieldAccessExpr):
            base = self._build_expr(expr.obj)
            return self._offset_addr(base, self._field_offset(self._receiver_class(expr.obj), expr.field_name))
        if isinstance(expr, IndexExpr):
            base = self._build_expr(expr.obj)
            index = self._build_expr(expr.index)
            addr = self._tmp()
            elem = self._concrete(expr.inferred_type)
            self._emit(IRInstr(op=IROp.PTR_ADD, dest=addr, src1=base, src2=index, type_size=self._size(elem)))
            return addr
        if isinstance(expr, DerefExpr):
            return self._build_expr(expr.operand)
        if isinstance(expr, (CallExpr, MethodCallExpr)):
            return self._build_expr(expr)
        raise CodeGenError(f"unsupported place {type(expr).__name__}")

    @staticmethod
    def _field_offset(ct: ClassType, name: str) -> int:
        if name not in ct.offsets:
            raise CodeGenError(f"class '{ct.name}' has no field '{name}'")
        return ct.offsets[name]

    def _receiver_class(self, obj: Expr) -> ClassType:
        """The static class of the object ``obj`` denotes: itself, or what its Ptr or Ref points to."""
        ty = self._concrete(obj.inferred_type)
        if isinstance(ty, (PtrType_, RefType)):
            ty = ty.inner
        if not isinstance(ty, ClassType):
            raise CodeGenError(f"field access on {ty}")
        return ty

    def _build_binary(self, expr: BinaryExpr) -> str:
        if expr.op in ("&&", "||", "==", "!=", "<", ">", "<=", ">="):
            return self._materialize(lambda false_label: self._build_condition(expr, false_label))
        left = self._build_expr(expr.left)
        right = self._build_expr(expr.right)
        result = self._tmp()
        ty = expr.inferred_type
        if isinstance(ty, FloatType):
            op = {"+": IROp.FADD, "-": IROp.FSUB, "*": IROp.FMUL, "/": IROp.FDIV}[expr.op]
            self._emit(IRInstr(op=op, dest=result, src1=left, src2=right))
            return result
        op = {"+": IROp.ADD, "-": IROp.SUB, "*": IROp.MUL, "/": self._division_op(ty),
              "%": self._modulo_op(ty)}[expr.op]
        self._emit(IRInstr(op=op, dest=result, src1=left, src2=right))
        return self._coerce(result, ty)

    def _build_unary(self, expr: UnaryExpr) -> str:
        if expr.op in ("post++", "post--"):
            return self._build_post_update(expr)
        if expr.op == "!":
            return self._materialize(lambda false_label: self._build_condition(expr, false_label))
        operand = self._build_expr(expr.operand)
        result = self._tmp()
        if isinstance(expr.operand.inferred_type, FloatType):
            zero = self._tmp()
            self._emit(IRInstr(op=IROp.FCONST, dest=zero, imm=0.0))
            self._emit(IRInstr(op=IROp.FSUB, dest=result, src1=zero, src2=operand))
            return result
        self._emit(IRInstr(op=IROp.RSB, dest=result, src1=operand, src2=self._const(0)))
        return self._coerce(result, expr.inferred_type)

    def _build_post_update(self, expr: UnaryExpr) -> str:
        target = expr.operand
        ty = self._concrete(target.inferred_type)
        local = (self._locals[target.name]
                 if isinstance(target, IdentifierExpr) and target.ref_kind in {"local", "param"} else None)
        addr = self._place_addr(target) if local is None else None
        old = self._tmp()
        self._emit(IRInstr(op=IROp.MOV, dest=old, src1=local if local is not None else self._load(addr, ty)))
        updated = self._tmp()
        op = IROp.ADD if expr.op == "post++" else IROp.SUB
        self._emit(IRInstr(op=op, dest=updated, src1=old, src2=self._const(1)))
        updated = self._coerce(updated, ty)
        if local is not None:
            self._emit(IRInstr(op=IROp.MOV, dest=local, src1=updated))
        else:
            self._store(updated, addr, ty)
        return old

    # ------------------------------------------------------------------ calls

    def _object_result(self, ty: VelaType, dest: str | None) -> str | None:
        """The slot a by-value object result is written to: ``dest``, else a temporary."""
        ty = self._concrete(ty)
        if not isinstance(ty, ClassType):
            return None
        return dest if dest is not None else self._temp(ty)

    def _build_call(self, expr: CallExpr, dest: str | None = None) -> str:
        if expr.intrinsic is not None:
            return self._build_intrinsic(expr, dest)
        if not isinstance(expr.callee, IdentifierExpr):
            raise CodeGenError(f"unsupported call target {type(expr.callee).__name__}")
        key = expr.callee.key
        fn = self._decls.get(key)
        if fn is None:
            raise CodeGenError(f"function '{key}' has no implementation")
        _, params = self._tc.signature(fn)
        values = self._build_args(expr.args, params)
        slot = self._object_result(expr.inferred_type, dest)
        result = self._tmp()
        self._call(key, ([slot] if slot is not None else []) + values, result)
        return slot if slot is not None else result

    def _build_method_call(self, expr: MethodCallExpr, dest: str | None = None) -> str:
        receiver = self._concrete(expr.obj.inferred_type)
        obj = self._build_expr(expr.obj)
        method = self._decls.get(expr.method_key) or self._method_decl(expr)
        _, params = self._tc.signature(method)
        values = self._build_args(expr.args, params)
        slot = self._object_result(expr.inferred_type, dest)
        args = [obj, *([slot] if slot is not None else []), *values]
        result = self._tmp()
        if isinstance(receiver, ClassType) and self._is_exact(expr.obj):
            # An object in an exact place has exactly its static class: call the implementation directly.
            entry = self._tc.vtables[receiver.name].entry_at(
                self._tc.vtables[receiver.name].slot_for(expr.method))
            self._call(entry.mangled_name, args, result)
        else:
            self._emit_vcall(expr.owner_key, expr.method, args, result, receiver)
        return slot if slot is not None else result

    def _method_decl(self, expr: MethodCallExpr) -> FunctionDecl:
        owner = self._tc.class_types.get(expr.owner_key) or self._tc.type_types.get(expr.owner_key)
        method = self._tc._find_method(owner, expr.method) if owner is not None else None
        if method is None:
            raise CodeGenError(f"method '{expr.method}' has no declaration")
        return method

    def _vtable_of(self, owner_key: str):
        if owner_key in self._tc.vtables:
            return self._tc.vtables[owner_key]
        return self._tc.type_layout(owner_key)

    def _emit_vcall(self, owner_key: str, method: str, args: list[str], result: str,
                    receiver: VelaType) -> None:
        slot = self._vtable_of(owner_key).slot_for(method)
        static = receiver.inner if isinstance(receiver, (PtrType_, RefType)) else receiver
        for index, arg in enumerate(args):
            self._emit(IRInstr(op=IROp.PARAM, src1=arg, imm=index))
        self._emit(IRInstr(op=IROp.VCALL, dest=result, src1=args[0], label=method, imm=slot,
                           arg_count=len(args), receiver_class=getattr(static, "name", owner_key)))

    def _build_multi_dispatch(self, expr: MultiDispatchExpr) -> str:
        owner = self._tc.class_types.get(expr.owner_key) or self._tc.type_types.get(expr.owner_key)
        method = self._tc._find_method(owner, expr.method)
        _, params = self._tc.signature(method)
        params = [self._concrete(ty) for ty in params]
        # Arguments are evaluated once; each call receives its own copy of an object argument.
        shared = []
        for arg in sorted(expr.args, key=lambda a: a.param_index):
            ty = params[arg.param_index]
            if isinstance(ty, ClassType):
                staged = self._temp(ty)
                self._build_object_into(arg.value, staged, ty)
                shared.append(staged)
            else:
                shared.append(self._build_value(arg.value, ty))
        for target in expr.targets:
            obj = self._build_expr(target)
            values = []
            for value, ty in zip(shared, params):
                if isinstance(ty, ClassType):
                    copy = self._frame(ty)
                    self._copy(ty, value, copy)
                    value = copy
                values.append(value)
            receiver = self._concrete(target.inferred_type)
            if isinstance(receiver, ClassType) and self._is_exact(target):
                vt = self._tc.vtables[receiver.name]
                self._call(vt.entry_at(vt.slot_for(expr.method)).mangled_name, [obj, *values], self._tmp())
            else:
                self._emit_vcall(expr.owner_key, expr.method, [obj, *values], self._tmp(), receiver)
        return self._const(0)

    # ------------------------------------------------------------- intrinsics

    def _build_intrinsic(self, expr: CallExpr, dest: str | None) -> str:
        key = expr.intrinsic
        if key == INIT_KEY:
            return self._build_init(expr, dest)
        if key == SIZEOF_KEY:
            return self._const(self._size(self._concrete(expr.type_values[0])))
        value = expr.args[0].value
        if key == CAST_KEY:
            return self._coerce(self._build_expr(value), self._concrete(expr.type_values[0]))
        if key == FREE_KEY:
            self._build_free(self._build_expr(value), self._concrete(expr.type_values[0]))
            return self._const(0)
        if key == PRINT_KEY:
            ty = self._concrete(expr.type_values[0])
            printed = self._build_expr(value)
            syscall = PRINT_VALUE_SYSCALL
            if isinstance(ty, ClassType) and ty.name == STRING_KEY:
                printed = self._load(self._offset_addr(printed, ty.offsets[STRING_TEXT_FIELD]),
                                     dict(ty.fields)[STRING_TEXT_FIELD])
                syscall = PRINT_TEXT_SYSCALL
            elif isinstance(value, StringLiteral):
                # A literal is the address of its zero-terminated text, as a String's ptr.
                syscall = PRINT_TEXT_SYSCALL
            self._emit(IRInstr(op=IROp.PRINT_SYSCALL, src1=printed, imm=syscall))
            return self._const(0)
        raise CodeGenError(f"unknown intrinsic '{key}'")

    def _build_init(self, expr: CallExpr, dest: str | None) -> str:
        ty = self._concrete(expr.type_values[0])
        ct = ty.inner if isinstance(ty, PtrType_) else ty
        owner = self._tc.effective_on_alloc(ct.name)
        params = self._tc.signature(owner.on_alloc)[1] if owner is not None else []
        # The arguments are complete before the object's memory changes.
        values = self._build_args(expr.args, params)
        if not isinstance(ty, PtrType_):
            addr = dest if dest is not None else self._temp(ct)
            self._construct_at(ct, addr, values)
            return addr
        addr = self._tmp()
        self._call("__malloc", [self._const(self._size(ct))], addr)
        # An exhausted heap gives null: nothing is built, and the arguments OnAlloc would own are destroyed here.
        owned = [(value, param) for value, param in zip(values, map(self._concrete, params))
                 if self._tc.is_destructible(param)]
        uid = self._next_uid()
        end_label = f"__init_end_{uid}"
        null_label = f"__init_null_{uid}" if owned else end_label
        self._emit(IRInstr(op=IROp.CMP, src1=addr, src2=self._const(0)))
        self._emit(IRInstr(op=IROp.BRANCH_EQ, label=null_label))
        self._construct_at(ct, addr, values)
        if owned:
            self._emit(IRInstr(op=IROp.BRANCH, label=end_label))
            self._emit(IRInstr(op=IROp.LABEL, label=null_label))
            for value, param in owned:
                self._destroy(value, param)
        self._emit(IRInstr(op=IROp.LABEL, label=end_label))
        return addr

    def _build_free(self, pointer: str, pointee: VelaType) -> None:
        """`Free(p)`: nothing for null; the dynamic class's destruction through the vtable, then the memory.

        The runtime's `__free` ignores null itself, so only a destruction needs the test.
        """
        if not (isinstance(pointee, (ClassType, TypeDeclType)) and self._may_need_destruction(pointee)):
            self._call("__free", [pointer])
            return
        end_label = f"__free_skip_{self._next_uid()}"
        self._emit(IRInstr(op=IROp.CMP, src1=pointer, src2=self._const(0)))
        self._emit(IRInstr(op=IROp.BRANCH_EQ, label=end_label))
        self._destroy_virtual(pointer, pointee)
        self._call("__free", [pointer])
        self._emit(IRInstr(op=IROp.LABEL, label=end_label))

    def _may_need_destruction(self, static: ClassType | TypeDeclType) -> bool:
        """Whether an object reached as ``static`` can belong to a class with a destruction routine."""
        return any(vt.destroy is not None and self._tc.is_subtype(key, static.name)
                   for key, vt in self._tc.vtables.items())
