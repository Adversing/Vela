from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field

from src.errors import SemanticError
from src.parser.ast_nodes import ClassDecl, TypeDecl, FunctionDecl


# Slot of the OnFree pointer, the vtable word before method slot 0.
ONFREE_SLOT = -1


@dataclass
class VtableEntry:
    method_name: str
    mangled_name: str  # e.g. ClassName_method
    slot_index: int


@dataclass
class VtableInfo:
    class_name: str
    entries: list[VtableEntry] = field(default_factory=list)
    class_size: int = 0  # total instance size in bytes
    # Effective OnFree: the class's own, else the nearest ancestor's.
    on_free: VtableEntry | None = None

    def slot_for(self, method: str) -> int | None:
        for e in self.entries:
            if e.method_name == method:
                return e.slot_index
        return None

    def entry_at(self, slot: int) -> VtableEntry | None:
        if slot == ONFREE_SLOT:
            return self.on_free
        for e in self.entries:
            if e.slot_index == slot:
                return e
        return None

    def slots(self) -> list[VtableEntry]:
        """Every dispatchable vtable word: OnFree, then the method slots."""
        return ([self.on_free] if self.on_free is not None else []) + self.entries


class InheritanceResolver:
    """Validates inheritance chains and builds vtables."""

    def __init__(self) -> None:
        self._classes: dict[str, ClassDecl] = {}
        self._types: dict[str, TypeDecl] = {}
        self._vtables: dict[str, VtableInfo] = {}
        # Slot layout seen through a `type` reference: Storeable's slots, then
        # the skeletons of the type chain from its root down.
        self.type_layouts: dict[str, VtableInfo] = {}
        self._field_sizes: dict[str, int] = {}
        # The Storeable root class, once loaded.
        self.root: str | None = None

    # Classes and types are keyed by full path identity (ClassDecl.key);
    # their parents by ClassDecl.parent_key.
    def register_class(self, cls: ClassDecl) -> None:
        self._classes[cls.key] = cls

    def register_type(self, td: TypeDecl) -> None:
        self._types[td.key] = td

    def resolve_all(self, type_size_fn) -> dict[str, VtableInfo]:
        """Build vtables for all registered classes. type_size_fn(TypeExpr) -> int."""
        # Nested implicit-base imports can resolve a class before its parent
        # is attached. Rebuild after every registration/parent update rather
        # than retaining a layout computed from that incomplete graph.
        self._vtables = {}
        for cls in self._classes.values():
            if cls.parent and cls.parent_key not in self._classes and cls.parent_key not in self._types:
                raise SemanticError(
                    f"class '{cls.name}' extends unknown class or type '{cls.parent}'",
                    cls.location,
                )
        for name in self._types:
            self._check_cycle(name, self._types, "type ")
        for name in self._classes:
            self._check_cycle(name, self._classes, "")
        for name, cls in self._classes.items():
            self._validate_skeletons(cls)
        for name in self._classes:
            if name not in self._vtables:
                self._build_vtable(name, type_size_fn)
        self.type_layouts = {}
        if self.root in self._vtables:
            for name in self._types:
                self.type_layouts[name] = self._extend_with_type(self._vtables[self.root], name)
        return self._vtables

    def type_chain(self, name: str) -> list[TypeDecl]:
        """The `type` ``name`` and the types it extends, from the root down."""
        chain: list[TypeDecl] = []
        td = self._types.get(name)
        while td is not None:
            chain.append(td)
            td = self._types.get(td.parent_key)
        return chain[::-1]

    @staticmethod
    def _check_cycle(name: str, declarations: Mapping[str, ClassDecl | TypeDecl], kind: str) -> None:
        """Reject a cycle of parents reached from ``name``, naming every declaration in it.

        The error is reported on the cycle member with the smallest full path,
        so it does not depend on the order in which modules were loaded.
        """
        chain: list[str] = []
        while name in declarations and name not in chain:
            chain.append(name)
            name = declarations[name].parent_key
        if name not in chain:
            return
        cycle = chain[chain.index(name):]
        start = cycle.index(min(cycle))
        cycle = cycle[start:] + cycle[:start]
        names = [f"{kind}'{declarations[key].name}'" for key in cycle]
        listed = names[0] if len(names) == 1 else f"{', '.join(names[:-1])} and {names[-1]}"
        raise SemanticError(
            f"inheritance cycle detected involving {listed}",
            declarations[cycle[0]].location,
            hint="a class or type cannot be its own ancestor; break the cycle of parents",
        )

    def _validate_skeletons(self, cls: ClassDecl) -> None:
        """Ensure all skeleton methods from parent type are implemented."""
        if not cls.parent:
            return
        if cls.parent_key not in self._types:
            # A class parent already implements its own type's skeletons.
            return
        impl_names = {m.name for m in cls.methods}
        for parent_type in self.type_chain(cls.parent_key):
            for m in parent_type.methods:
                if m.is_skeleton and m.name not in impl_names:
                    raise SemanticError(
                        f"class '{cls.name}' must implement skeleton method '{m.name}' "
                        f"from type '{parent_type.name}'",
                        cls.location,
                    )

    def _build_vtable(self, name: str, type_size_fn) -> VtableInfo:
        if name in self._vtables:
            return self._vtables[name]

        cls = self._classes[name]
        parent_vtable: VtableInfo | None = None

        if cls.parent_key in self._classes:
            parent_vtable = self._build_vtable(cls.parent_key, type_size_fn)
        elif name != self.root and self.root in self._classes:
            # Storeable's slots first, then the `type` chain from its root down.
            parent_vtable = self._build_vtable(self.root, type_size_fn)
            if cls.parent_key in self._types:
                parent_vtable = self._extend_with_type(parent_vtable, cls.parent_key)

        vt = VtableInfo(class_name=name, entries=[], class_size=0)
        if cls.on_free is not None:
            vt.on_free = VtableEntry("OnFree", cls.on_free.key, ONFREE_SLOT)
        elif parent_vtable is not None:
            vt.on_free = parent_vtable.on_free

        # copy parent vtable entries
        if parent_vtable:
            for entry in parent_vtable.entries:
                vt.entries.append(VtableEntry(
                    method_name=entry.method_name,
                    mangled_name=entry.mangled_name,
                    slot_index=entry.slot_index,
                ))

        # add/override with own methods
        for method in cls.methods:
            mangled = method.key
            existing_slot = vt.slot_for(method.name)
            if existing_slot is not None:
                # override
                for e in vt.entries:
                    if e.method_name == method.name:
                        e.mangled_name = mangled
                        break
            else:
                slot = len(vt.entries)
                vt.entries.append(VtableEntry(
                    method_name=method.name,
                    mangled_name=mangled,
                    slot_index=slot,
                ))

        # compute class size: parent instance layout + own fields. The parent
        # layout already includes the vtable pointer and inherited fields.
        size = parent_vtable.class_size if parent_vtable else 2
        for f in cls.fields:
            size += type_size_fn(f.type_expr)
        vt.class_size = size
        self._vtables[name] = vt
        return vt

    def _extend_with_type(self, base: VtableInfo, name: str) -> VtableInfo:
        """``base`` followed by the skeleton slots of the chain of type ``name``, root first."""
        vt = VtableInfo(class_name=name, entries=list(base.entries),
                        class_size=base.class_size, on_free=base.on_free)
        for td in self.type_chain(name):
            for m in td.methods:
                if vt.slot_for(m.name) is None:
                    vt.entries.append(VtableEntry(
                        method_name=m.name,
                        mangled_name=m.key,
                        slot_index=len(vt.entries),
                    ))
        return vt
