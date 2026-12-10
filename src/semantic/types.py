from __future__ import annotations

from dataclasses import dataclass, field, replace


@dataclass(frozen=True)
class VelaType:
    """Base class for all Vela types."""
    def size(self) -> int:
        return 0

    def is_numeric(self) -> bool:
        return False

    def is_signed(self) -> bool:
        return False

    def is_float(self) -> bool:
        return False


@dataclass(frozen=True)
class VoidType(VelaType):
    def __str__(self) -> str:
        return "U0"


@dataclass(frozen=True)
class IntType(VelaType):
    bits: int = 16
    signed: bool = False

    def size(self) -> int:
        return self.bits // 8

    def is_numeric(self) -> bool:
        return True

    def is_signed(self) -> bool:
        return self.signed

    def __str__(self) -> str:
        prefix = "I" if self.signed else "U"
        return f"{prefix}{self.bits}"


@dataclass(frozen=True)
class BoolType(VelaType):
    """`B8`: one byte holding 0 or 1."""
    def size(self) -> int:
        return 1

    def __str__(self) -> str:
        return "B8"


@dataclass(frozen=True)
class FloatType(VelaType):
    bits: int = 16

    def size(self) -> int:
        return 2

    def is_numeric(self) -> bool:
        return True

    def is_float(self) -> bool:
        return True

    def __str__(self) -> str:
        return f"F{self.bits}"


@dataclass(frozen=True)
class PtrType_(VelaType):
    """`Ptr<T>`: the address of values of type T; indexable; may be null."""
    inner: VelaType = field(default_factory=VoidType)
    # The alias name the source used for this type, kept for messages.
    display: str = field(default="", compare=False)

    def size(self) -> int:
        return 2

    def __str__(self) -> str:
        return self.display or f"Ptr<{self.inner}>"


@dataclass(frozen=True)
class RefType(VelaType):
    """`Ref<T>`: a reference to an object of class or `type` T, never null."""
    inner: VelaType = field(default_factory=VoidType)
    # The alias name the source used for this type, kept for messages.
    display: str = field(default="", compare=False)

    def size(self) -> int:
        return 2

    def __str__(self) -> str:
        return self.display or f"Ref<{self.inner}>"


@dataclass(frozen=True)
class ClassType(VelaType):
    # Full path identity (`mod::Name`, an instance `mod::Name<mod2::P>`). Layout
    # data must not change nominal identity or take part in equality/hash.
    name: str = ""
    # The parent class (Storeable for a class without one) and the `type`
    # the class declares as parent: inheritance lives in the type objects.
    parent: ClassType | None = field(default=None, compare=False, repr=False)
    interface: TypeDeclType | None = field(default=None, compare=False, repr=False)
    # Instance fields with their byte offsets, inherited ones first (vtable at 0).
    fields: tuple[tuple[str, VelaType], ...] = field(default=(), compare=False)
    offsets: dict[str, int] = field(default_factory=dict, hash=False, compare=False)
    methods: tuple[str, ...] = field(default=(), compare=False)
    vtable_index: dict[str, int] = field(default_factory=dict, hash=False, compare=False)
    total_size: int = field(default=0, compare=False)
    # Whether the class or an ancestor declares OnFree, or a field needs destruction.
    destructible: bool = field(default=False, compare=False)
    laid_out: bool = field(default=False, compare=False)
    # A generic class's instance: the template's key and the type arguments.
    template: str | None = field(default=None, compare=False)
    args: tuple[VelaType, ...] = field(default=(), compare=False)
    # Source spelling used in messages.
    display: str = field(default="", compare=False)
    # This object and its copies spelled through an alias (see `spelled`).
    spellings: list[ClassType] = field(default_factory=list, compare=False, repr=False)

    def __post_init__(self) -> None:
        self.spellings.append(self)

    def spelled(self, display: str) -> ClassType:
        """The same class spelled ``display`` in messages; it shares the layout filled later."""
        return replace(self, display=display)

    @property
    def canonical(self) -> ClassType:
        return self.spellings[0]

    def complete(self, **layout) -> None:
        """Fill in this class's layout and ancestors once they are known.

        The checker keeps a single ClassType object per class, and its alias
        spellings share the update, so references resolved before the layout
        never hold a stale snapshot. Only fields that do not take part in
        equality or hashing may change.
        """
        _complete(self.spellings, layout)

    @property
    def copyable(self) -> bool:
        return not self.destructible

    def size(self) -> int:
        return self.total_size

    def __str__(self) -> str:
        return self.display or self.name


@dataclass(frozen=True)
class TypeDeclType(VelaType):
    """Represents a 'type' (interface/abstract). ``name`` is its full path identity."""
    name: str = ""
    methods: tuple[str, ...] = ()
    display: str = field(default="", compare=False)
    # The `type` this one extends (`type B : A`), set once it is resolved.
    parent: TypeDeclType | None = field(default=None, compare=False, repr=False)
    # This object and its copies spelled through an alias (see ClassType.spelled).
    spellings: list[TypeDeclType] = field(default_factory=list, compare=False, repr=False)

    def __post_init__(self) -> None:
        self.spellings.append(self)

    def spelled(self, display: str) -> TypeDeclType:
        return replace(self, display=display)

    @property
    def canonical(self) -> TypeDeclType:
        return self.spellings[0]

    def complete(self, **values) -> None:
        """Set the parent of this type's single object (see ClassType.complete)."""
        _complete(self.spellings, values)

    def __str__(self) -> str:
        return self.display or self.name


@dataclass(frozen=True)
class TypeParamType(VelaType):
    """A generic parameter seen opaquely in its generic body."""
    name: str = ""
    owner: str = ""
    bound: ClassType | TypeDeclType | None = field(default=None, compare=False)

    def __str__(self) -> str:
        return self.name


@dataclass(frozen=True)
class SelfType(VelaType):
    """`Self` in a method's return type: the static class of the receiver at each call."""
    def __str__(self) -> str:
        return "Self"


# singleton primitive types
U0 = VoidType()
U8 = IntType(bits=8, signed=False)
I8 = IntType(bits=8, signed=True)
U16 = IntType(bits=16, signed=False)
I16 = IntType(bits=16, signed=True)
F16 = FloatType(bits=16)
B8 = BoolType()
SELF = SelfType()
NULL_PTR = PtrType_(inner=VoidType())


def _complete(spellings: list, values: dict) -> None:
    for name, value in values.items():
        if spellings[0].__dataclass_fields__[name].compare:
            raise TypeError(f"'{name}' is part of the type's identity")
        for member in spellings:
            object.__setattr__(member, name, value)


def spelled(ty: VelaType, display: str) -> VelaType:
    """``ty`` named by the alias ``display`` in messages; primitives keep their own name."""
    if isinstance(ty, (ClassType, TypeDeclType)):
        return ty.spelled(display)
    if isinstance(ty, (PtrType_, RefType)):
        return replace(ty, display=display)
    return ty


def unspelled(ty: VelaType) -> VelaType:
    """``ty`` without alias names: an inferred type, such as an address, has no declared spelling."""
    if isinstance(ty, PtrType_):
        return PtrType_(unspelled(ty.inner))
    if isinstance(ty, RefType):
        return RefType(unspelled(ty.inner))
    if isinstance(ty, (ClassType, TypeDeclType)):
        return ty.canonical
    return ty


def is_object(ty: VelaType) -> bool:
    """A value of a class (or `type`) type: stored inline, never in a register."""
    return isinstance(ty, (ClassType, TypeDeclType))


def is_address(ty: VelaType) -> bool:
    return isinstance(ty, (PtrType_, RefType))


def is_subtype(source: VelaType, target: VelaType) -> bool:
    """Whether ``source`` (a class or `type`) is ``target`` or derives from it.

    Classes derive from their parent class and from their `type` parent;
    a `type` derives from the `type` it extends.
    """
    if source == target:
        return True
    if isinstance(source, ClassType):
        return any(up is not None and is_subtype(up, target) for up in (source.parent, source.interface))
    if isinstance(source, TypeDeclType):
        return source.parent is not None and is_subtype(source.parent, target)
    return False


def substitute_self(ty: VelaType, cls: VelaType | None) -> VelaType:
    """``ty`` with `Self` replaced by ``cls``."""
    if cls is None:
        return ty
    if isinstance(ty, SelfType):
        return cls
    if isinstance(ty, PtrType_):
        return PtrType_(substitute_self(ty.inner, cls))
    if isinstance(ty, RefType):
        return RefType(substitute_self(ty.inner, cls))
    return ty


def contains_self(ty: VelaType) -> bool:
    if isinstance(ty, SelfType):
        return True
    return isinstance(ty, (PtrType_, RefType)) and contains_self(ty.inner)


def _upcast(source: VelaType, target: VelaType, self_class: VelaType | None) -> bool:
    """Pointee conversion of an upcast: D to B when D derives from B (`Self` is the current class)."""
    if source == target:
        return True
    actual = self_class if isinstance(source, SelfType) else source
    return actual is not None and is_subtype(actual, target) and not isinstance(target, SelfType)


def types_compatible(target: VelaType, source: VelaType, self_class: VelaType | None = None) -> bool:
    """Whether a ``source`` value converts implicitly to ``target``.

    ``self_class`` is the class whose method is being checked: there `Ref<Self>`
    converts to `Ref` of that class and of its ancestors.
    """
    if target == source:
        return True
    # numeric widening.  Signed-to-unsigned conversions are always explicit,
    # and unsigned-to-signed is only implicit when the target has more bits and
    # can represent every value of the source type.
    if isinstance(target, IntType) and isinstance(source, IntType):
        if target.signed == source.signed:
            return target.bits >= source.bits
        if target.signed and not source.signed:
            return target.bits > source.bits
        return False
    if isinstance(target, FloatType) and isinstance(source, FloatType):
        return True
    if isinstance(target, RefType):
        return isinstance(source, RefType) and _upcast(source.inner, target.inner, self_class)
    if isinstance(target, PtrType_) and isinstance(source, (PtrType_, RefType)):
        if isinstance(target.inner, VoidType):
            return True
        if isinstance(source, PtrType_) and isinstance(source.inner, VoidType):
            return True
        if is_object(target.inner) or isinstance(target.inner, SelfType):
            return _upcast(source.inner, target.inner, self_class)
        return target.inner == source.inner
    return False
