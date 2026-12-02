from __future__ import annotations

from dataclasses import dataclass, field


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
    def size(self) -> int:
        return 0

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
    inner: VelaType = field(default_factory=VoidType)
    # Source spelling and the implicit reference introduced by a class name
    # are not part of the runtime type or its identity.
    source_name: str | None = field(default=None, compare=False)
    implicit_class_ref: bool = field(default=False, compare=False)

    def size(self) -> int:
        return 2  # 16-bit address

    def __str__(self) -> str:
        return self.source_name or self._pointer_spelling()

    def _pointer_spelling(self) -> str:
        # Inferred addresses have no declared spelling. Expanding inner
        # pointers is essential: &object has type Ptr<Ptr<Box>>, not Ptr<Box>
        # just because the object's annotation was the shorthand `Box`.
        inner = self.inner._pointer_spelling() if isinstance(self.inner, PtrType_) else str(self.inner)
        return f"Ptr<{inner}>"


@dataclass(frozen=True)
class ClassType(VelaType):
    # Full path identity (`mod::Name`). Layout data must not change nominal
    # identity or recursively participate in equality/hash.
    name: str = ""
    # The parent class (Storeable for a class without one) and the `type`
    # the class declares as parent: inheritance lives in the type objects.
    parent: ClassType | None = field(default=None, compare=False, repr=False)
    interface: TypeDeclType | None = field(default=None, compare=False, repr=False)
    fields: tuple[tuple[str, VelaType], ...] = field(default=(), compare=False)
    methods: tuple[str, ...] = field(default=(), compare=False)
    vtable_index: dict[str, int] = field(default_factory=dict, hash=False, compare=False)
    total_size: int = field(default=0, compare=False)
    is_boolean: bool = field(default=False, compare=False)
    # Source spelling used in messages.
    display: str = field(default="", compare=False)

    def complete(self, **layout) -> None:
        """Fill in this class's layout and ancestors once they are known.

        The checker keeps a single ClassType object per class, created when the
        class is declared, so references resolved before its layout (fields
        naming later classes) never hold a stale snapshot. Only fields that do
        not take part in equality or hashing may change.
        """
        for name, value in layout.items():
            if self.__dataclass_fields__[name].compare:
                raise TypeError(f"'{name}' is part of the type's identity")
            object.__setattr__(self, name, value)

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

    def complete(self, **values) -> None:
        """Set the parent of this type's single object (see ClassType.complete)."""
        for name, value in values.items():
            if self.__dataclass_fields__[name].compare:
                raise TypeError(f"'{name}' is part of the type's identity")
            object.__setattr__(self, name, value)

    def __str__(self) -> str:
        return self.display or self.name


# singleton primitive types
U0 = VoidType()
U8 = IntType(bits=8, signed=False)
I8 = IntType(bits=8, signed=True)
U16 = IntType(bits=16, signed=False)
I16 = IntType(bits=16, signed=True)
F16 = FloatType(bits=16)
NULL_PTR = PtrType_(inner=VoidType())

PRIMITIVE_MAP: dict[str, VelaType] = {
    "U0": U0, "U8": U8, "I8": I8, "U16": U16, "I16": I16,
    "F16": F16,
}


def is_bool_like(ty: VelaType) -> bool:
    """Only references to the resolver-proven standard-library Bool class."""
    if isinstance(ty, PtrType_) and isinstance(ty.inner, ClassType):
        return ty.inner.is_boolean
    return False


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


def is_object_reference(ty: VelaType) -> bool:
    """A reference to an object: `Ptr<C>` (spelled `C`) for a class or `type` C."""
    return isinstance(ty, PtrType_) and isinstance(ty.inner, (ClassType, TypeDeclType))


def types_compatible(target: VelaType, source: VelaType) -> bool:
    """Check if source can be assigned to target."""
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
    # pointer compatibility
    if isinstance(target, PtrType_) and isinstance(source, PtrType_):
        if is_object_reference(target):
            # Upcast only at the object-reference level. Ptr<U0> needs Cast;
            # the checker admits the `null` literal itself.
            return is_object_reference(source) and is_subtype(source.inner, target.inner)
        if isinstance(target.inner, VoidType) or isinstance(source.inner, VoidType):
            return True
        return target.inner == source.inner
    return False
