from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from src.errors import SourceLocation, SourceSpan

@dataclass
class ASTNode:
    location: SourceLocation | None = field(default=None, repr=False, kw_only=True)
    span: SourceSpan | None = field(default=None, repr=False, kw_only=True)


@dataclass
class Program(ASTNode):
    modules: list[ModuleDecl] = field(default_factory=list)


@dataclass
class ModuleDecl(ASTNode):
    name: str = ""
    imports: list[ImportDecl] = field(default_factory=list)
    # Declarations, including nested `module` declarations, in source order.
    body: list[ASTNode] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)


@dataclass
class ImportItem(ASTNode):
    """One leaf of an import tree: `a::b::Name` or `a::b::*`."""
    path: list[str] = field(default_factory=list)
    glob: bool = False


@dataclass
class ImportDecl(ASTNode):
    items: list[ImportItem] = field(default_factory=list)


@dataclass
class GenericParam(ASTNode):
    """`T` or `T : Bound` in a generic parameter list."""
    name: str = ""
    bound: str | None = None


@dataclass
class PrimitiveDecl(ASTNode):
    """`primitive Name<params>?;`: a type whose representation the compiler supplies."""
    name: str = ""
    generic_params: list[GenericParam] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    key: str | None = field(default=None, repr=False)


@dataclass
class AliasDecl(ASTNode):
    name: str = ""
    target_type: TypeExpr | None = None
    tags: list[str] = field(default_factory=list)


@dataclass
class VarDecl(ASTNode):
    type_expr: TypeExpr | None = None
    name: str = ""
    initializer: Expr | None = None
    tags: list[str] = field(default_factory=list)
    # Module-level variables and static fields: full path identity, set by the checker.
    key: str | None = field(default=None, repr=False)
    resolved_type: Any = field(default=None, repr=False)


@dataclass
class FunctionDecl(ASTNode):
    return_type: TypeExpr | None = None
    name: str = ""
    params: list[ParamDecl] = field(default_factory=list)
    body: list[Stmt] = field(default_factory=list)
    is_skeleton: bool = False
    # False for `F(...);`: only an `[[intrinsic]]` prelude function has no body.
    has_body: bool = True
    # `(...)`: an intrinsic taking the parameters of the effective OnAlloc.
    variadic: bool = False
    generic_params: list[GenericParam] = field(default_factory=list)
    # OnAlloc only: `: Parent(args)` between parameters and body.
    base_init: BaseInit | None = None
    tags: list[str] = field(default_factory=list)
    # Full path identity (`mod::F`, methods `mod::C.M`), set by the checker.
    key: str | None = field(default=None, repr=False)
    # Set by the checker: the class declaring a method, and the resolved return type.
    owner_key: str | None = field(default=None, repr=False)
    resolved_return: Any = field(default=None, repr=False)


@dataclass
class BaseInit(ASTNode):
    parent_type: NamedType | None = None
    args: list[Argument] = field(default_factory=list)
    # The initialized class's identity, set by the checker.
    class_key: str | None = field(default=None, repr=False)

    @property
    def class_name(self) -> str:
        return type_spelling(self.parent_type) if self.parent_type else ""


@dataclass
class ParamDecl(ASTNode):
    type_expr: TypeExpr | None = None
    name: str = ""
    resolved_type: Any = field(default=None, repr=False)


@dataclass
class ClassDecl(ASTNode):
    name: str = ""
    parent: NamedType | None = None
    fields: list[VarDecl] = field(default_factory=list)
    methods: list[FunctionDecl] = field(default_factory=list)
    on_alloc: FunctionDecl | None = None
    on_free: FunctionDecl | None = None
    generic_params: list[GenericParam] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    # Full path identities of the class and of its declared parent, set by the checker.
    key: str | None = field(default=None, repr=False)
    parent_key: str | None = field(default=None, repr=False)


@dataclass
class TypeDecl(ASTNode):
    name: str = ""
    parent: NamedType | None = None
    methods: list[FunctionDecl] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    key: str | None = field(default=None, repr=False)
    parent_key: str | None = field(default=None, repr=False)


@dataclass
class TypeExpr(ASTNode):
    pass


@dataclass
class NamedType(TypeExpr):
    """`a::b::Name` with optional type arguments `<T, U>`; `Self` is the reserved name."""
    name: str = ""
    args: list[TypeExpr] = field(default_factory=list)


def type_spelling(texpr: TypeExpr | None) -> str:
    """A type expression as written: `Ptr<Array<P>>`."""
    if not isinstance(texpr, NamedType):
        return "?"
    if not texpr.args:
        return texpr.name
    return f"{texpr.name}<{', '.join(type_spelling(arg) for arg in texpr.args)}>"


@dataclass
class Stmt(ASTNode):
    pass


@dataclass
class ExprStmt(Stmt):
    expr: Expr | None = None


@dataclass
class ReturnStmt(Stmt):
    value: Expr | None = None


@dataclass
class IfStmt(Stmt):
    condition: Expr | None = None
    then_body: list[Stmt] = field(default_factory=list)
    else_body: list[Stmt] = field(default_factory=list)


@dataclass
class ForStmt(Stmt):
    init: Stmt | None = None
    condition: Expr | None = None
    update: Stmt | None = None
    body: list[Stmt] = field(default_factory=list)


@dataclass
class WhileStmt(Stmt):
    condition: Expr | None = None
    body: list[Stmt] = field(default_factory=list)


@dataclass
class Assignment(Stmt):
    target: Expr | None = None
    value: Expr | None = None
    op: str = "="  # =, +=, -=, *=, /=


@dataclass
class AsmBlock(Stmt):
    inputs: list[AsmBinding] = field(default_factory=list)
    outputs: list[AsmBinding] = field(default_factory=list)
    body: list[str] = field(default_factory=list)
    bindings: list[AsmBinding] = field(default_factory=list)
    # Vela names the block refers to, mapped to their identities by the checker.
    names: dict[str, str] = field(default_factory=dict, repr=False)


@dataclass
class AsmBinding(ASTNode):
    register: str = ""
    variable: str = ""
    tags: list[str] = field(default_factory=list)
    # Identity of the module-level variable bound, set by the checker.
    key: str | None = field(default=None, repr=False)


@dataclass
class Expr(ASTNode):
    inferred_type: Any = field(default=None, repr=False)


@dataclass
class IntLiteral(Expr):
    value: int = 0


@dataclass
class FloatLiteral(Expr):
    value: float = 0.0


@dataclass
class StringLiteral(Expr):
    value: str = ""


@dataclass
class CharLiteral(Expr):
    value: str = ""


@dataclass
class NullLiteral(Expr):
    pass


@dataclass
class BoolLiteral(Expr):
    value: bool = False


@dataclass
class IdentifierExpr(Expr):
    """A name or a path `a::b::C::member`; ``segment_args`` holds `<...>` written after a segment."""
    name: str = ""
    segment_args: dict[int, list[TypeExpr]] = field(default_factory=dict)
    # Identity of the module-level variable, static field or function it names, set by the checker.
    key: str | None = field(default=None, repr=False)
    # What the name denotes: "local", "param", "self", "field" (of self) or "global" (also a static field).
    ref_kind: str | None = field(default=None, repr=False)


@dataclass
class Argument(ASTNode):
    """One call argument: positional, or `name: value`."""
    value: Expr | None = None
    name: str | None = None
    # The index of the parameter the argument binds, set by the checker.
    param_index: int | None = field(default=None, repr=False)


@dataclass
class BinaryExpr(Expr):
    op: str = ""
    left: Expr | None = None
    right: Expr | None = None


@dataclass
class UnaryExpr(Expr):
    op: str = ""
    operand: Expr | None = None


@dataclass
class CallExpr(Expr):
    callee: IdentifierExpr | None = None
    type_args: list[TypeExpr] = field(default_factory=list)
    args: list[Argument] = field(default_factory=list)
    # Set by the checker: the intrinsic's key, or None for a function; the type arguments.
    intrinsic: str | None = field(default=None, repr=False)
    type_values: list[Any] = field(default_factory=list, repr=False)


@dataclass
class MethodCallExpr(Expr):
    obj: Expr | None = None
    method: str = ""
    args: list[Argument] = field(default_factory=list)
    method_location: SourceLocation | None = field(default=None, repr=False)
    # Set by the checker: the method called, and the class or `type` whose slot it uses.
    method_key: str | None = field(default=None, repr=False)
    owner_key: str | None = field(default=None, repr=False)


@dataclass
class FieldAccessExpr(Expr):
    obj: Expr | None = None
    field_name: str = ""
    field_location: SourceLocation | None = field(default=None, repr=False)


@dataclass
class IndexExpr(Expr):
    obj: Expr | None = None
    index: Expr | None = None


@dataclass
class DerefExpr(Expr):
    operand: Expr | None = None


@dataclass
class AddressOfExpr(Expr):
    operand: Expr | None = None


@dataclass
class MultiDispatchExpr(Expr):
    targets: list[Expr] = field(default_factory=list)
    method: str = ""
    args: list[Argument] = field(default_factory=list)
    # Key of the nearest common ancestor whose method slot every call uses.
    owner_key: str | None = None
