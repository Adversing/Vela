from __future__ import annotations

from dataclasses import dataclass, field


# Slot of the destroy routine, the vtable word before method slot 0.
DESTROY_SLOT = -1
# Method name of the destroy routine's vtable entry.
DESTROY_METHOD = "__destroy"


@dataclass
class VtableEntry:
    method_name: str
    mangled_name: str  # the implementing function's key, e.g. `mod::C.M`
    slot_index: int


@dataclass
class VtableInfo:
    class_name: str
    entries: list[VtableEntry] = field(default_factory=list)
    class_size: int = 0  # total instance size in bytes
    # The class's destroy routine (OnFree of the chain and object fields), or
    # None when objects of the class need no destruction.
    destroy: VtableEntry | None = None

    def slot_for(self, method: str) -> int | None:
        for e in self.entries:
            if e.method_name == method:
                return e.slot_index
        return None

    def entry_at(self, slot: int) -> VtableEntry | None:
        if slot == DESTROY_SLOT:
            return self.destroy
        for e in self.entries:
            if e.slot_index == slot:
                return e
        return None

    def slots(self) -> list[VtableEntry]:
        """Every dispatchable vtable word: the destroy routine, then the method slots."""
        return ([self.destroy] if self.destroy is not None else []) + self.entries
