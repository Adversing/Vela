"""Modules as namespaces: each module owns a scope nested in its enclosing module's."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field

from src.parser.ast_nodes import ModuleDecl
from src.semantic.scope import Scope, Symbol
from src.semantic.types import U0

# Kind of the placeholder symbol returned when two `*` imports of one level bring a name.
AMBIGUOUS = "ambiguous"

# Group phases, in order. A group reaches each phase for all its modules before the next.
DECLARED, IMPORTED, HEADERS, LAYOUT, SIGNATURES, CHECKED = range(6)


class ModuleScope(Scope):
    """A module's own names and explicit imports, over a lower layer of `*` imports."""

    def __init__(self, parent: Scope | None, name: str, depth: int) -> None:
        super().__init__(parent, name, depth)
        # Each entry maps names to symbols: a module's members or a folder's modules.
        self.globs: list[dict[str, Symbol]] = []
        # The modules whose `*` import made an entry of ``globs``.
        self.glob_modules: list[Namespace] = []

    def glob_lookup(self, name: str) -> Symbol | None:
        found = {id(sym): sym for names in self.globs if (sym := names.get(name)) is not None}
        if len(found) > 1:
            return Symbol(name=name, type=U0, kind=AMBIGUOUS, declaration=list(found.values()))
        return next(iter(found.values()), None)

    def lookup(self, name: str) -> Symbol | None:
        sym = self.lookup_local(name) or self.glob_lookup(name)
        if sym is not None:
            return sym
        return self.parent.lookup(name) if self.parent is not None else None

    def visible_symbols(self) -> dict[str, Symbol]:
        symbols = self.parent.visible_symbols() if self.parent is not None else {}
        for names in self.globs:
            symbols.update(names)
        symbols.update(self.all_symbols())
        return symbols


class PreludeScope(Scope):
    """The outermost scope: prelude names, whose modules load on first use."""

    def __init__(self, names: frozenset[str], load: Callable[[str], Symbol | None]) -> None:
        super().__init__(None, "prelude", 0)
        self._names = names
        self._load = load

    def lookup_local(self, name: str) -> Symbol | None:
        return self._load(name) if name in self._names else None

    def lookup(self, name: str) -> Symbol | None:
        return self.lookup_local(name)

    def visible_symbols(self) -> dict[str, Symbol]:
        return {}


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
