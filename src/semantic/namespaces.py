"""Modules as namespaces: each module owns a scope nested in its enclosing module's."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field

from src.parser.ast_nodes import ImportItem, ModuleDecl
from src.semantic.scope import Scope, Symbol
from src.semantic.types import U0

# Kind of the placeholder symbol returned when two `*` imports of one level bring a name.
AMBIGUOUS = "ambiguous"

# Group phases, in order. A group reaches each phase for all its modules before the next.
DECLARED, IMPORTED, HEADERS, LAYOUT, SIGNATURES, CHECKED = range(6)


@dataclass(eq=False)
class ImportBinding:
    """A name an import item binds in a module, and whether a lookup used it."""
    target: Symbol
    item: ImportItem
    used: bool = False


@dataclass(eq=False)
class GlobImport:
    """The names a `*` import brings: a module's members or a folder's modules."""
    names: dict[str, Symbol]
    item: ImportItem
    module: Namespace | None
    used: bool = False


class ModuleScope(Scope):
    """A module's own names, then its explicit imports, over a lower layer of `*` imports."""

    def __init__(self, parent: Scope | None, name: str, depth: int) -> None:
        super().__init__(parent, name, depth)
        self.imports: dict[str, ImportBinding] = {}
        self.globs: list[GlobImport] = []

    def lookup_local(self, name: str) -> Symbol | None:
        own = super().lookup_local(name)
        if own is not None:
            return own
        binding = self.imports.get(name)
        return binding.target if binding is not None else None

    def glob_lookup(self, name: str) -> Symbol | None:
        matches = [glob for glob in self.globs if name in glob.names]
        found = {id(glob.names[name]): glob.names[name] for glob in matches}
        if len(found) > 1:
            return Symbol(name=name, type=U0, kind=AMBIGUOUS, declaration=list(found.values()))
        for glob in matches:
            glob.used = True
        return next(iter(found.values()), None)

    def lookup(self, name: str) -> Symbol | None:
        own = super().lookup_local(name)
        if own is not None:
            return own
        binding = self.imports.get(name)
        if binding is not None:
            binding.used = True
            return binding.target
        sym = self.glob_lookup(name)
        if sym is not None:
            return sym
        return self.parent.lookup(name) if self.parent is not None else None

    def visible_symbols(self) -> dict[str, Symbol]:
        symbols = self.parent.visible_symbols() if self.parent is not None else {}
        for glob in self.globs:
            symbols.update(glob.names)
        symbols.update({name: binding.target for name, binding in self.imports.items()})
        symbols.update(self.all_symbols())
        return symbols


class PreludeScope(Scope):
    """The outermost scope: the visible names of the prelude module, loaded on first use."""

    def __init__(self, members: Callable[[], dict[str, Symbol]]) -> None:
        super().__init__(None, "prelude", 0)
        self._members = members

    def lookup_local(self, name: str) -> Symbol | None:
        symbol = self._members().get(name)
        return symbol if symbol is not None and symbol.visible else None

    def lookup(self, name: str) -> Symbol | None:
        return self.lookup_local(name)

    def visible_symbols(self) -> dict[str, Symbol]:
        return {name: symbol for name, symbol in self._members().items() if symbol.visible}


@dataclass(eq=False)
class Group:
    """Modules checked phase by phase together: one file's module tree.

    The entry file's top-level modules form one group, so they see each other.
    """
    namespaces: list[Namespace] = field(default_factory=list)
    phase: int = -1


@dataclass(eq=False)
class Namespace:
    key: str
    decl: ModuleDecl
    parent: Namespace | None
    scope: ModuleScope
    group: Group
    # Own declarations and nested modules: what `mod::Name` and `mod::*` reach.
    members: dict[str, Symbol] = field(default_factory=dict)
    # The module's own name binding (kind "module").
    symbol: Symbol | None = None


@dataclass(frozen=True)
class Folder:
    segments: tuple[str, ...]
