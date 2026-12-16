from __future__ import annotations

import copy
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from src.errors import DiagnosticCollector, SemanticError, VelaError, SourceLocation, SourceSpan, did_you_mean
from src.parser.ast_nodes import *
from src.semantic.types import (
    VelaType, VoidType, IntType, BoolType, FloatType, PtrType_, RefType, SelfType,
    ClassType, TypeDeclType, TypeParamType, U0, U8, I8, U16, I16, F16, B8, SELF, NULL_PTR,
    contains_self, is_object, is_subtype, spelled, substitute_self, types_compatible, unspelled,
)
from src.semantic.scope import Scope, ScopeStack, Symbol
from src.semantic.namespaces import (
    AMBIGUOUS, CHECKED, DECLARED, HEADERS, IMPORTED, LAYOUT, SIGNATURES,
    Folder, GlobImport, Group, ImportBinding, ModuleScope, Namespace, PreludeScope,
)
from src.semantic.inheritance import DESTROY_METHOD, DESTROY_SLOT, VtableEntry, VtableInfo
from src.semantic.stdlib_index import PRELUDE_PATH, import_suggestion
from src.semantic.tag_processor import process_tags
from src.codegen.cpu_target import (
    RUNTIME_DATA, RUNTIME_NAMES, asm_control_flow, asm_label_names,
)

# Declarations the compiler gives a meaning, by full path.
PRELUDE_KEY = "::".join(PRELUDE_PATH)
STOREABLE_PATH = ("stdlib", "core", "storeable")
STOREABLE_KEY = "stdlib::core::storeable::Storeable"
# Print records a String through its zero-terminated text, the `ptr` field.
STRING_KEY = "stdlib::types::string::String"
STRING_TEXT_FIELD = "ptr"

PRIMITIVES: dict[str, VelaType] = {f"{PRELUDE_KEY}::{ty}": ty for ty in (U0, U8, I8, U16, I16, F16, B8)}
PTR_KEY = f"{PRELUDE_KEY}::Ptr"
REF_KEY = f"{PRELUDE_KEY}::Ref"
INIT_KEY = f"{PRELUDE_KEY}::Init"
CAST_KEY = f"{PRELUDE_KEY}::Cast"
SIZEOF_KEY = f"{PRELUDE_KEY}::SizeOf"
FREE_KEY = f"{PRELUDE_KEY}::Free"
PRINT_KEY = f"{PRELUDE_KEY}::Print"
INTRINSICS = (INIT_KEY, CAST_KEY, SIZEOF_KEY, FREE_KEY, PRINT_KEY)

# Text of the "primitive type has no methods" hint only: it decides no rule.
_BOX_CLASS_HINT: dict[VelaType, str] = {
    I16: "stdlib::types::int::Int",
    U16: "stdlib::types::int::Int",
    I8: "stdlib::types::int::Int",
    U8: "stdlib::types::char::Char",
    F16: "stdlib::types::float::Float",
    B8: "stdlib::types::bool::Bool",
}

MAX_INSTANTIATION_DEPTH = 32

_MEMBER_KINDS = (AliasDecl, ClassDecl, TypeDecl, FunctionDecl, VarDecl, ModuleDecl, PrimitiveDecl)

_IMPLICIT_RECEIVER_NAME = "self"
_UNSUPPORTED_RECEIVER_NAME = "this"
_SELF_TYPE_NAME = "Self"

# Tags each declaration position accepts (`ASM(...)` bindings are checked apart).
_TAGS_BY_POSITION: dict[str, frozenset[str]] = {
    "field": frozenset({"get", "set", "visible", "static"}),
    "global": frozenset({"visible"}),
    "function": frozenset({"visible"}),
    "prelude function": frozenset({"intrinsic", "visible"}),
    "primitive": frozenset({"visible"}),
    "method": frozenset({"visible", "static"}),
    "class": frozenset({"visible"}),
    "type": frozenset({"visible"}),
    "alias": frozenset({"visible"}),
    "nested module": frozenset({"visible"}),
    "OnAlloc": frozenset(),
    "OnFree": frozenset(),
    "skeleton method": frozenset(),
    "top-level module": frozenset(),
}
_KNOWN_TAGS = frozenset({"get", "set", "visible", "static", "intrinsic", "in", "out"})


class InstantiationError(SemanticError):
    """An error of a generic instance, reported where the instance is first named."""


@dataclass(eq=False)
class Instance:
    """One instance of a generic class or function: a copy of the template with its type arguments."""
    key: str
    template: str
    args: tuple[VelaType, ...]
    decl: ClassDecl | FunctionDecl
    scope: Scope
    ns: Namespace
    display: str
    # Whether an argument contains type parameters: the instance is only checked, never built.
    abstract: bool
    # The template seen with its own parameters: the generic body's single check.
    identity: bool
    # Instances whose checking created this one, outermost first, and where the outermost is named.
    chain: tuple[str, ...]
    site: SourceLocation | None
    checked: bool = False


@dataclass(eq=False)
class FieldInfo:
    name: str
    type: VelaType
    owner: str  # key of the declaring class
    decl: VarDecl


@dataclass(eq=False)
class _Home:
    """Where a declaration's names resolve: its module, and for an instance the type arguments."""
    scope: Scope
    ns: Namespace
    instance: Instance | None


class TypeChecker:
    """Type checker and name resolver."""

    def __init__(self, module_resolver=None, diagnostics: DiagnosticCollector | None = None) -> None:
        self.diagnostics = diagnostics if diagnostics is not None else DiagnosticCollector()
        self.scopes = ScopeStack()
        # Resolved aliases by full path; pending ones by declaration id.
        self.aliases: dict[str, VelaType] = {}
        self._pending_aliases: dict[int, tuple[AliasDecl, Namespace, Symbol]] = {}
        # Aliases being resolved, in resolution order.
        self._active_aliases: dict[int, tuple[AliasDecl, Namespace]] = {}
        # Every table below is keyed by full path identity (see Namespace.key);
        # an instance of a generic class or function by its instance key.
        self.class_types: dict[str, ClassType] = {}
        self.class_decls: dict[str, ClassDecl] = {}
        self.type_decls: dict[str, TypeDecl] = {}
        self.type_types: dict[str, TypeDeclType] = {}
        self.vtables: dict[str, VtableInfo] = {}
        self.type_layouts: dict[str, VtableInfo] = {}
        # Classes whose type arguments contain type parameters: checked, never built.
        self.abstract_classes: set[str] = set()
        # Module variables and static fields: (key, type, initializer), and the
        # keys of the object ones in the order startup constructs them.
        self.globals: list[tuple[str, VelaType, Expr | None]] = []
        self.object_globals: list[str] = []
        self._global_groups: dict[str, Group] = {}
        # Functions to build: module functions and concrete function instances.
        self.functions: list[FunctionDecl] = []
        self.string_literals: list[str] = []
        self.string_labels: dict[str, str] = {}
        self._current_func: FunctionDecl | None = None
        self._current_class: str | None = None
        self._current_ns: Namespace | None = None
        self._current_instance: Instance | None = None
        self._current_static = False
        # Locals holding the address of local memory: symbol id -> the local it points into.
        self._local_addresses: dict[int, str] = {}
        self._module_resolver = module_resolver
        self.namespaces: list[Namespace] = []
        self._groups: list[Group] = []
        # Groups whose current phase is running, and the phases running, innermost last.
        self._running: list[Group] = []
        self._phase_stack: list[int] = []
        self._entry_group: Group | None = None
        self._entry_modules: dict[str, Namespace] = {}
        self._namespaces_by_key: dict[str, Namespace] = {}
        self._file_modules: dict[tuple[str, ...], Namespace] = {}
        self._folders: dict[tuple[str, ...], Symbol] = {}
        self._namespace_keys: set[str] = set()
        self._prelude_ns: Namespace | None = None
        self._prelude = PreludeScope(self._prelude_members)
        # ASM operand names that are no visible function or global, checked once
        # every block's labels are known: name, block location, the error to
        # report when the name is not a label either (None: unknown name), and
        # the functions and globals visible from the block.
        self._asm_operands: list[tuple[str, SourceLocation | None, SemanticError | None, list[str]]] = []
        self._asm_labels: set[str] = set()
        # Keep each resolved annotation in its declaring scope. Imported
        # members and IR lowering must not resolve private aliases again in
        # the consumer's scope. Retaining the node also prevents id reuse.
        self._resolved_types: dict[int, tuple[TypeExpr, VelaType]] = {}
        self._homes: dict[int, _Home] = {}
        # Generic declarations by key; `Ref` too, whose bound `_bound` resolves.
        self._templates: dict[str, tuple[ClassDecl | FunctionDecl | PrimitiveDecl, Namespace]] = {}
        self._instances: dict[str, Instance] = {}
        self._pending_instances: list[Instance] = []
        self._headers_done: set[str] = set()
        self._headers_active: list[str] = []
        self._layout_active: list[str] = []
        self._fields: dict[str, list[FieldInfo]] = {}
        self._signatures: dict[int, tuple[VelaType, list[VelaType]]] = {}
        self._var_types: dict[int, VelaType] = {}
        self._static_members: dict[str, dict[str, Symbol]] = {}
        self._destructible: dict[str, bool] = {}
        self._bounds: dict[tuple[str, str], ClassType | TypeDeclType | None] = {}

    # ---------------------------------------------------------------- modules

    def check(self, program: Program) -> None:
        seen_modules: set[str] = set()
        for mod in program.modules:
            self._reject_unsupported_receiver_name(mod.name, "module", mod.location)
            if mod.name in seen_modules:
                raise SemanticError(
                    f"duplicate module '{mod.name}' in the same source file",
                    mod.location,
                    hint="rename one module; modules in the same file must have distinct names",
                )
            seen_modules.add(mod.name)
        self._check_single_entry_point(program)
        self._entry_group = self._new_group()
        for mod in program.modules:
            self._entry_modules[mod.name] = self._declare_namespace(mod, mod.name, None, self._entry_group)
        self._entry_group.phase = DECLARED
        self._load_prelude()
        self._advance(CHECKED)
        self._drain_instances()
        self._check_asm_operands()
        self._warn_unused_imports()
        # A module loads after the module that names it: construct the object
        # globals of later-loaded modules first, each module's in declaration order.
        load_order = {id(group): index for index, group in enumerate(self._groups)}
        self.object_globals = [
            key for key, _ in sorted(
                ((key, index) for index, (key, ty, _) in enumerate(self.globals) if isinstance(ty, ClassType)),
                key=lambda item: (-load_order[id(self._global_groups[item[0]])], item[1]),
            )
        ]

    def _check_single_entry_point(self, program: Program) -> None:
        mains = [node for mod in program.modules for node in mod.body
                 if isinstance(node, FunctionDecl) and node.name == "main" and not node.is_skeleton]
        if len(mains) > 1:
            raise SemanticError(
                "more than one entry point 'main' in the top-level modules of the entry file",
                mains[1].location,
                hint="keep exactly one top-level function main; nested modules may declare their own",
            )

    def _new_group(self) -> Group:
        group = Group()
        self._groups.append(group)
        return group

    def _resolver(self):
        if self._module_resolver is None:
            from src.semantic.module_resolver import ModuleResolver
            first = next(iter(self._entry_modules.values()), None)
            filename = first.decl.location.file if first and first.decl.location else "<stdin>"
            self._module_resolver = ModuleResolver(Path(filename).resolve().parent)
        return self._module_resolver

    def _load_prelude(self) -> None:
        """Load `stdlib::core::prelude`, whose visible names every module sees, and check it is complete."""
        try:
            ns = self._load_file_module(PRELUDE_PATH)
        except SemanticError:
            raise
        except VelaError as exc:
            raise SemanticError("the prelude stdlib/core/prelude.vl cannot be loaded", None,
                                hint=exc.message) from exc
        self._prelude_ns = ns
        declared = {node.key for node in ns.decl.body if isinstance(node, (PrimitiveDecl, FunctionDecl))}
        expected = [(key, "primitive") for key in (*PRIMITIVES, PTR_KEY, REF_KEY)]
        expected += [(key, "intrinsic") for key in INTRINSICS]
        for key, kind in expected:
            if key not in declared:
                raise SemanticError(
                    f"stdlib::core::prelude must declare the {kind} '{key.rsplit('::', 1)[1]}'",
                    ns.decl.location,
                    hint="restore the declaration in stdlib/core/prelude.vl",
                )

    def _prelude_members(self) -> dict[str, Symbol]:
        return self._prelude_ns.members if self._prelude_ns is not None else {}

    def _declare_namespace(self, decl: ModuleDecl, key: str, parent: Namespace | None,
                           group: Group) -> Namespace:
        """Create the namespace of ``decl`` and its nested modules, and declare their names."""
        while key in self._namespace_keys:
            key = f"{key}#"
        self._namespace_keys.add(key)
        self._check_tags(decl.tags, "nested module" if parent else "top-level module", decl.name, decl.location)
        outer = parent.scope if parent is not None else self._prelude
        ns = Namespace(key, decl, parent, ModuleScope(outer, decl.name, outer.depth + 1), group)
        # Top-level modules are always reachable; nested ones get their tags below.
        ns.symbol = Symbol(name=decl.name, type=U0, kind="module", declaration=ns, visible=True)
        self._namespaces_by_key[key] = ns
        group.namespaces.append(ns)
        self.namespaces.append(ns)
        self._check_duplicate_top_level_declarations(decl)
        for node in decl.body:
            symbol = self._declare_member(ns, node)
            symbol.owner = ns
            symbol.visible = "visible" in node.tags
            ns.members[node.name] = symbol
            ns.scope.define(node.name, symbol)
        return ns

    @staticmethod
    def _check_tags(tags: list[str], position: str, name: str,
                    location: SourceLocation | None) -> None:
        """Reject repeated tags and tags the declaration position does not accept."""
        allowed = _TAGS_BY_POSITION[position]
        shown = "function" if position == "prelude function" else position
        where = f"{shown} '{name}'" if position not in {"OnAlloc", "OnFree"} else f"{position} of class '{name}'"
        accepts = f"{where} accepts " + (", ".join(sorted(allowed)) if allowed else "no tags")
        seen: set[str] = set()
        for tag in tags:
            if tag in seen:
                raise SemanticError(f"duplicate tag '{tag}' on {where}", location, hint="list each tag once")
            seen.add(tag)
            if tag in allowed:
                continue
            if tag in _KNOWN_TAGS:
                raise SemanticError(f"tag '{tag}' is not allowed on {where}", location, hint=accepts)
            raise SemanticError(f"unknown tag '{tag}' on {where}", location,
                                hint=did_you_mean(tag, allowed or _KNOWN_TAGS) or accepts)
        if position == "field" and "static" in seen:
            for tag in ("get", "set"):
                if tag in seen:
                    raise SemanticError(f"tag '{tag}' is not allowed on static field '{name}'", location,
                                        hint="a static field is reached by name, as in Counter::created")

    def _declare_member(self, ns: Namespace, node: ASTNode) -> Symbol:
        path = f"{ns.key}::{node.name}"
        home = _Home(ns.scope, ns, None)
        if isinstance(node, ModuleDecl):
            return self._declare_namespace(node, path, ns, ns.group).symbol
        if isinstance(node, PrimitiveDecl):
            if ns.key != PRELUDE_KEY:
                raise SemanticError("primitive declarations are reserved to stdlib::core::prelude", node.location,
                                    hint="declare a class instead")
            self._check_tags(node.tags, "primitive", node.name, node.location)
            if path not in PRIMITIVES and path not in (PTR_KEY, REF_KEY):
                raise SemanticError(
                    f"unknown primitive '{node.name}'",
                    node.location,
                    hint="the compiler provides U0, U8, I8, U16, I16, F16, B8, Ptr and Ref",
                )
            node.key = path
            if path == REF_KEY:
                self._templates[path] = (node, ns)
            return Symbol(name=node.name, type=PRIMITIVES.get(path, U0), kind="primitive", declaration=node)
        if isinstance(node, ClassDecl):
            self._check_class_tags(node)
            node.key = path
            if node.generic_params:
                self._templates[path] = (node, ns)
                return Symbol(name=node.name, type=U0, kind="class", declaration=node)
            process_tags(node)
            self._register_class(node, path, node.name, home)
            return Symbol(name=node.name, type=self.class_types[path], kind="class", declaration=node)
        if isinstance(node, TypeDecl):
            self._check_tags(node.tags, "type", node.name, node.location)
            for method in node.methods:
                self._check_tags(method.tags, "skeleton method", method.name, method.location)
            node.key = path
            for method in node.methods:
                method.key = f"{path}.{method.name}"
                method.owner_key = path
                self._homes[id(method)] = home
            self._homes[id(node)] = home
            self.type_decls[path] = node
            ty = TypeDeclType(name=path, methods=tuple(m.name for m in node.methods), display=node.name)
            self.type_types[path] = ty
            return Symbol(name=node.name, type=ty, kind="type", declaration=node)
        if isinstance(node, AliasDecl):
            self._check_tags(node.tags, "alias", node.name, node.location)
            symbol = Symbol(name=node.name, type=U0, kind="alias", declaration=node)
            self._pending_aliases[id(node)] = (node, ns, symbol)
            return symbol
        if isinstance(node, FunctionDecl):
            self._check_tags(node.tags, "prelude function" if ns.key == PRELUDE_KEY else "function",
                             node.name, node.location)
            self._check_function_form(node, "intrinsic" in node.tags, path)
            is_entry = node.name == "main" and ns.parent is None and ns.group is self._entry_group
            node.key = "main" if is_entry else path
            self._homes[id(node)] = home
            if node.generic_params:
                self._templates[path] = (node, ns)
            return Symbol(name=node.name, type=U0, kind="func", declaration=node)
        self._check_tags(node.tags, "global", node.name, node.location)
        node.key = path
        self._homes[id(node)] = home
        return Symbol(name=node.name, type=U0, kind="var", is_global=True, declaration=node)

    def _check_function_form(self, fn: FunctionDecl, intrinsic: bool, path: str) -> None:
        """Only an `[[intrinsic]]` prelude function has no body, and only it takes `...`."""
        if intrinsic:
            if path not in INTRINSICS:
                raise SemanticError(f"unknown intrinsic '{fn.name}'", fn.location,
                                    hint="the compiler provides Init, Cast, SizeOf, Free and Print")
            if fn.has_body:
                raise SemanticError(f"intrinsic function '{fn.name}' must not have a body", fn.location,
                                    hint="end the declaration with ';'")
            return
        if not fn.has_body:
            raise SemanticError(f"function '{fn.name}' has no body", fn.location,
                                hint="add a body in braces")
        if fn.variadic:
            raise SemanticError("'...' is only allowed in an [[intrinsic]] declaration", fn.location,
                                hint="declare each parameter")

    def _check_class_tags(self, node: ClassDecl) -> None:
        self._check_tags(node.tags, "class", node.name, node.location)
        for fld in node.fields:
            self._check_tags(fld.tags, "field", fld.name, fld.location)
        for method in node.methods:
            self._check_tags(method.tags, "method", method.name, method.location)
            self._check_function_form(method, False, "")
        for hook, position in ((node.on_alloc, "OnAlloc"), (node.on_free, "OnFree")):
            if hook is not None:
                self._check_tags(hook.tags, position, node.name, hook.location)

    def _register_class(self, node: ClassDecl, key: str, display: str, home: _Home) -> ClassType:
        """Give the class ``node`` (a plain class or an instance copy) its keys, type and home."""
        node.key = key
        self._homes[id(node)] = home
        self._key_class_functions(node, home)
        self.class_decls[key] = node
        # The class's only type object; header and layout complete it later.
        ct = ClassType(name=key, display=display)
        self.class_types[key] = ct
        statics: dict[str, Symbol] = {}
        for fld in node.fields:
            if "static" in fld.tags:
                fld.key = f"{key}::{fld.name}"
                self._homes[id(fld)] = home
                statics[fld.name] = Symbol(name=fld.name, type=U0, kind="var", is_global=True, is_static=True,
                                           declaration=fld, class_name=key, owner=home.ns,
                                           visible=self._field_is_public(fld))
        for method in node.methods:
            if "static" in method.tags:
                statics[method.name] = Symbol(name=method.name, type=U0, kind="func", is_static=True,
                                              declaration=method, class_name=key, owner=home.ns,
                                              visible="visible" in method.tags)
        self._static_members[key] = statics
        return ct

    def _key_class_functions(self, cls: ClassDecl, home: _Home) -> None:
        for method in cls.methods:
            separator = "::" if "static" in method.tags else "."
            method.key = f"{cls.key}{separator}{method.name}"
            method.owner_key = cls.key
            self._homes[id(method)] = home
        for hook, label in ((cls.on_alloc, "OnAlloc"), (cls.on_free, "OnFree")):
            if hook is not None:
                hook.key = f"{cls.key}.{label}"
                hook.owner_key = cls.key
                self._homes[id(hook)] = home

    def _load_file_module(self, segments: tuple[str, ...]) -> Namespace:
        """The namespace of the module file ``segments`` (``pkg::sub::mod``), loading it once."""
        ns = self._file_modules.get(segments)
        if ns is None:
            decl = self._resolver().load(list(segments))
            group = self._new_group()
            ns = self._declare_namespace(decl, "::".join(segments), None, group)
            group.phase = DECLARED
            self._file_modules[segments] = ns
            if self._phase_stack and self._phase_stack[-1] == CHECKED:
                # A body reached a new file: what it uses needs the signatures.
                self._advance(SIGNATURES)
        return ns

    def _folder_symbol(self, segments: tuple[str, ...]) -> Symbol:
        symbol = self._folders.get(segments)
        if symbol is None:
            symbol = Symbol(name=segments[-1], type=U0, kind="folder", declaration=Folder(segments))
            self._folders[segments] = symbol
        return symbol

    def _require(self, group: Group, phase: int) -> None:
        """Bring ``group`` to ``phase`` before its declarations are used from outside it."""
        if group.phase < phase:
            self._advance(phase)

    def _advance(self, upto: int) -> None:
        """Bring every loaded group to ``upto``, the lowest phase first.

        Groups move through each phase together, so imports may form any cycle:
        a phase needs from other groups only what an earlier phase completed.
        Looking up a name, checking its visibility and binding an import need
        the declarations; a class layout needs its parents' headers; a body
        needs the signatures it calls. Only cycles between declarations
        (aliases, class or `type` parents) are errors.
        """
        while True:
            pending = [g for g in self._groups if g.phase < upto and g not in self._running]
            if not pending:
                return
            low = min(g.phase for g in pending)
            self._run_phase([g for g in pending if g.phase == low], low + 1)

    def _run_phase(self, batch: list[Group], phase: int) -> None:
        phases = {
            IMPORTED: self._import_phase,
            HEADERS: self._header_phase,
            LAYOUT: self._layout_phase,
            SIGNATURES: self._signature_phase,
            CHECKED: self._body_phase,
        }
        saved = self._save_context()
        self._running.extend(batch)
        self._phase_stack.append(phase)
        try:
            for group in batch:
                for ns in list(group.namespaces):
                    self._enter_namespace(ns)
                    phases[phase](ns)
            for group in batch:
                group.phase = phase
            if phase == CHECKED:
                self._drain_instances()
        finally:
            self._phase_stack.pop()
            del self._running[-len(batch):]
            self._restore_context(saved)

    def _save_context(self) -> tuple:
        return (self.scopes.current, self._current_ns, self._current_func, self._current_class,
                self._current_instance, self._current_static, self._local_addresses)

    def _restore_context(self, saved: tuple) -> None:
        self.scopes.enter(saved[0])
        (self._current_ns, self._current_func, self._current_class, self._current_instance,
         self._current_static, self._local_addresses) = saved[1:]

    def _enter_namespace(self, ns: Namespace) -> None:
        self.scopes.enter(ns.scope)
        self._current_ns = ns
        self._current_func = None
        self._current_class = None
        self._current_instance = None
        self._current_static = False

    @contextmanager
    def _at_home(self, node: ASTNode) -> Iterator[_Home]:
        """Resolve names as the declaration ``node`` does: in its module, with its type arguments."""
        home = self._homes[id(node)]
        saved = self._save_context()
        self.scopes.enter(home.scope)
        self._current_ns = home.ns
        self._current_instance = home.instance
        self._current_func = None
        self._current_class = None
        self._current_static = False
        try:
            yield home
        finally:
            self._restore_context(saved)

    # ----------------------------------------------------------- name lookup

    def _lookup_name(self, name: str, location: SourceLocation | None) -> Symbol | None:
        """A name as written: a path `a::b::C`, or a bare name found lexically."""
        if "::" in name:
            return self._resolve_path(name.split("::"), location)
        symbol = self.scopes.current.lookup(name)
        if symbol is not None and symbol.kind == AMBIGUOUS:
            paths = ", ".join(sorted(self._symbol_path(c) for c in symbol.declaration))
            raise SemanticError(
                f"'{name}' is ambiguous: more than one '*' import brings it ({paths})",
                location,
                hint="import the one you mean explicitly, or write its path",
            )
        return symbol

    @staticmethod
    def _symbol_path(symbol: Symbol) -> str:
        declaration = symbol.declaration
        return getattr(declaration, "key", None) or symbol.name

    def _resolve_path(self, segments: list[str], location: SourceLocation | None,
                      segment_args: dict[int, list[TypeExpr]] | None = None) -> Symbol:
        """The symbol a path names; type arguments after a segment instantiate a generic class."""
        segment_args = segment_args or {}
        symbol = self._first_segment(segments[0], location)
        symbol = self._apply_segment_args(symbol, segments[0], segment_args.get(0), location)
        for index in range(1, len(segments)):
            symbol = self._path_member(symbol, segments[index], "::".join(segments[:index]), location)
            symbol = self._apply_segment_args(symbol, "::".join(segments[:index + 1]),
                                              segment_args.get(index), location)
        return symbol

    def _first_segment(self, name: str, location: SourceLocation | None) -> Symbol:
        symbol = self._lookup_name(name, location)
        if symbol is not None and symbol.kind not in {"var", "param"}:
            return symbol
        root = self._current_ns
        while root is not None and root.parent is not None:
            root = root.parent
        if root is not None and root.group is self._entry_group and name in self._entry_modules:
            return self._entry_modules[name].symbol
        if root is not None and root.group is not self._entry_group and root.decl.name == name:
            return root.symbol
        found = self._resolver().find([name])
        if found == "file":
            return self._load_file_module((name,)).symbol
        if found == "folder":
            return self._folder_symbol((name,))
        raise SemanticError(
            f"undefined module or folder '{name}'",
            location,
            hint="start a path at an imported or enclosing module, a module of this file, "
                 "or a folder of the project or stdlib roots",
        )

    def _apply_segment_args(self, symbol: Symbol, spelled: str, args: list[TypeExpr] | None,
                            location: SourceLocation | None) -> Symbol:
        """`Array<I16>` in a path: the instance's class symbol."""
        if args is None:
            return symbol
        if symbol.kind != "class" or not getattr(symbol.declaration, "generic_params", None):
            raise SemanticError(
                f"{spelled} expects 0 type arguments, got {len(args)}",
                location,
                hint="only generic classes and functions take type arguments",
            )
        ct = self._class_instance(symbol.declaration.key, args, location)
        return Symbol(name=symbol.name, type=ct, kind="class", declaration=self.class_decls[ct.name],
                      owner=symbol.owner, visible=symbol.visible)

    def _path_member(self, symbol: Symbol, segment: str, prefix: str,
                     location: SourceLocation | None) -> Symbol:
        if symbol.kind == "module":
            ns = symbol.declaration
            member = ns.members.get(segment)
            if member is None:
                raise SemanticError(
                    f"module '{prefix}' has no element '{segment}'",
                    location,
                    hint=did_you_mean(segment, ns.members) or None,
                )
            if not self._accessible(member):
                raise self._private_error(f"'{prefix}::{segment}'", ns, location)
            return member
        if symbol.kind == "folder":
            segments = (*symbol.declaration.segments, segment)
            found = self._resolver().find(list(segments))
            if found == "file":
                return self._load_file_module(segments).symbol
            if found == "folder":
                return self._folder_symbol(segments)
            raise SemanticError(f"folder '{prefix}' has no module or folder '{segment}'", location)
        if symbol.kind == "class":
            return self._static_path_member(self._class_of_symbol(symbol, prefix, location), segment, location)
        raise SemanticError(
            f"'{prefix}' is a {self._symbol_kind_name(symbol)}, not a module; "
            "'::' reaches only into modules, folders and the static members of classes",
            location,
            hint="use '.' on an object for its fields and methods",
        )

    def _class_of_symbol(self, symbol: Symbol, spelled: str, location: SourceLocation | None) -> ClassType:
        declaration = symbol.declaration
        if declaration.generic_params and declaration.key in self._templates:
            count = len(declaration.generic_params)
            raise SemanticError(
                f"{spelled} expects {count} type argument{'s' if count != 1 else ''}, got 0",
                location,
                hint=f"write the type arguments, as in {spelled}<...>",
            )
        return symbol.type

    def _static_path_member(self, ct: ClassType, name: str, location: SourceLocation | None) -> Symbol:
        """`Counter::created`: a static member of the class or of an ancestor."""
        member = self._static_member(ct, name)
        if member is not None:
            if not self._accessible(member):
                kind = "method" if member.kind == "func" else "field"
                raise self._private_error(f"static {kind} '{name}' of class {self._class_display(member.class_name)}",
                                          member.owner, location)
            return member
        receiver = ct.display[:1].lower() or "x"
        if self._find_field(ct, name) is not None:
            raise SemanticError(
                f"'{name}' is an instance field of {ct}; use an object, as in {receiver}.{name}",
                location,
                hint="'::' after a class reaches its static members",
            )
        if self._find_method(ct, name) is not None:
            raise SemanticError(
                f"'{name}' is an instance method of {ct}; use an object, as in {receiver}.{name}()",
                location,
                hint="'::' after a class reaches its static members",
            )
        raise self._undefined_name_error(
            "static member", name, location, self._location_span(location, len(name)),
            self._static_member_names(ct), owner=f"class {ct}",
        )

    # ------------------------------------------------------------- visibility

    def _sees_privates_of(self, ns: Namespace) -> bool:
        """Whether the current module is ``ns`` or nested in it, and so uses its private names."""
        current = self._current_ns
        while current is not None:
            if current is ns:
                return True
            current = current.parent
        return False

    def _accessible(self, symbol: Symbol) -> bool:
        return symbol.visible or symbol.owner is None or self._sees_privates_of(symbol.owner)

    def _namespace_of(self, key: str) -> Namespace:
        """The module declaring the class, `type` or function with key ``key`` (an instance's template's)."""
        decl = self.class_decls.get(key) or self.type_decls.get(key)
        if decl is not None:
            return self._homes[id(decl)].ns
        return self._namespaces_by_key[key.rsplit("::", 1)[0]]

    @staticmethod
    def _private_error(subject: str, ns: Namespace, location: SourceLocation | None,
                       span: SourceSpan | None = None) -> SemanticError:
        return SemanticError(f"{subject} is private to module '{ns.key}'", location, span=span,
                             hint=f"mark it [[visible]] in module {ns.key}")

    @staticmethod
    def _field_is_public(fld: VarDecl) -> bool:
        # With get/set, `[[visible]]` publishes the accessors and the field stays private.
        return "visible" in fld.tags and not {"get", "set"} & set(fld.tags)

    def _method_is_public(self, method: FunctionDecl) -> bool:
        """`[[visible]]`, a skeleton of a visible `type`, or the implementation of a public inherited method."""
        owner_key = method.owner_key
        if owner_key in self.type_decls:
            return "visible" in self.type_decls[owner_key].tags
        if "visible" in method.tags:
            return True
        if "static" in method.tags:
            return False
        for ancestor in self._ancestors(self.class_types[owner_key])[1:]:
            inherited = self._own_method(ancestor, method.name)
            if inherited is not None:
                return self._method_is_public(inherited)
        return False

    def _check_method_access(self, method: FunctionDecl, location: SourceLocation | None) -> None:
        owner_key = method.owner_key
        ns = self._namespace_of(owner_key)
        if not self._method_is_public(method) and not self._sees_privates_of(ns):
            kind = "class" if owner_key in self.class_types else "type"
            raise self._private_error(f"method '{method.name}' of {kind} {self._class_display(owner_key)}",
                                      ns, location)

    def _class_display(self, key: str) -> str:
        ty = self.class_types.get(key) or self.type_types.get(key)
        return str(ty) if ty is not None else key

    @staticmethod
    def _symbol_kind_name(symbol: Symbol) -> str:
        return {"func": "function", "var": "variable", "param": "parameter",
                "typeparam": "type parameter"}.get(symbol.kind, symbol.kind)

    # ---------------------------------------------------------------- imports

    def _import_phase(self, ns: Namespace) -> None:
        for imp in ns.decl.imports:
            for item in imp.items:
                for index, segment in enumerate(item.path):
                    subject = "import module" if index == len(item.path) - 1 else "import package"
                    self._reject_unsupported_receiver_name(segment, subject, item.location)
                target = self._resolve_path(item.path, item.location)
                if item.glob:
                    self._bind_glob(ns, target, item)
                else:
                    self._bind_import(ns, item.path[-1], target, item)

    def _warn_duplicate_import(self, spelled: str, first: ImportItem, item: ImportItem) -> None:
        line = first.location.line if first.location else 0
        self.diagnostics.warn(
            f"duplicate import of '{spelled}' (already imported at line {line})",
            item.location,
            hint="remove the repeated import",
        )

    def _bind_glob(self, ns: Namespace, target: Symbol, item: ImportItem) -> None:
        spelled = "::".join(item.path)
        for glob in ns.scope.globs:
            if glob.item.path == item.path:
                self._warn_duplicate_import(f"{spelled}::*", glob.item, item)
                return
        if target.kind == "module":
            module = target.declaration
            names = {name: symbol for name, symbol in module.members.items() if self._accessible(symbol)}
            ns.scope.globs.append(GlobImport(names, item, module))
        elif target.kind == "folder":
            names = self._resolver().folder_modules(list(target.declaration.segments))
            ns.scope.globs.append(GlobImport(
                {name: self._path_member(target, name, spelled, item.location) for name in names}, item, None,
            ))
        else:
            raise SemanticError(
                f"cannot import '{spelled}::*': '{spelled}' is a {self._symbol_kind_name(target)}",
                item.location,
                hint="'*' imports the elements of a module or the modules of a folder",
            )

    def _bind_import(self, ns: Namespace, name: str, target: Symbol, item: ImportItem) -> None:
        if self._prelude_ns is not None and target.owner is self._prelude_ns and ns is not self._prelude_ns:
            self.diagnostics.warn(
                f"redundant import of '{name}': it is in the prelude",
                item.location,
                hint="remove the import; prelude names are visible in every module",
            )
            return
        existing = ns.scope.imports.get(name)
        if existing is not None:
            if existing.target is target:
                self._warn_duplicate_import(name, existing.item, item)
                return
            first = "::".join(existing.item.path[:-1])
            second = "::".join(item.path[:-1])
            raise SemanticError(
                f"'{name}' is imported from two different modules: {first} and {second}",
                item.location,
                hint="import one of them, and refer to the other one by its path",
            )
        own = ns.members.get(name)
        if own is not None:
            raise SemanticError(
                f"import of '{name}' conflicts with the {self._symbol_kind_name(own)} "
                f"'{name}' declared in module '{ns.decl.name}'",
                item.location,
                hint="rename the declaration, or refer to the imported element by its path",
            )
        ns.scope.imports[name] = ImportBinding(target, item)

    def _warn_unused_imports(self) -> None:
        for ns in self.namespaces:
            bindings = {id(binding.item): binding for binding in ns.scope.imports.values()}
            globs = {id(glob.item): glob for glob in ns.scope.globs}
            for imp in ns.decl.imports:
                for item in imp.items:
                    binding = bindings.get(id(item))
                    if binding is not None and not binding.used:
                        self.diagnostics.warn(f"unused import '{item.path[-1]}'", item.location,
                                              hint="remove the import")
                    glob = globs.get(id(item))
                    if glob is not None and not glob.used:
                        self.diagnostics.warn(f"unused import '{'::'.join(item.path)}::*'", item.location,
                                              hint="no name used in this module comes from this import; remove it")

    # ---------------------------------------------------------------- headers

    def _header_phase(self, ns: Namespace) -> None:
        for node in ns.decl.body:
            if isinstance(node, ClassDecl):
                if node.generic_params:
                    self._instantiate(node.key, self._identity_args(node.key), node.location)
                else:
                    self._class_header(node.key)
            elif isinstance(node, TypeDecl):
                self._type_header(node.key)
            elif isinstance(node, FunctionDecl) and node.generic_params and node.has_body:
                self._instantiate(node.key, self._identity_args(node.key), node.location)

    def _class_header(self, key: str) -> None:
        """Resolve the parent of class ``key`` and check its members' names, once."""
        if key in self._headers_done:
            return
        if key in self._headers_active:
            self._raise_inheritance_cycle(self._headers_active[self._headers_active.index(key):])
        decl = self.class_decls[key]
        self._require(self._homes[id(decl)].ns.group, IMPORTED)
        self._headers_active.append(key)
        try:
            with self._at_home(decl):
                self._resolve_class_parent(decl)
            self._check_class_members(decl)
        finally:
            self._headers_active.pop()
        self._headers_done.add(key)

    def _resolve_class_parent(self, decl: ClassDecl) -> None:
        ct = self.class_types[decl.key]
        parent_class: ClassType | None = None
        interface: TypeDeclType | None = None
        if decl.parent is not None:
            parent = self._resolve_parent(
                decl.parent, f"class '{decl.name}' extends unknown class or type '{type_spelling(decl.parent)}'",
            )
            if isinstance(parent, ClassType):
                if parent.name == STOREABLE_KEY:
                    raise SemanticError(
                        f"class '{decl.name}' must not explicitly extend Storeable; "
                        f"all classes inherit Storeable implicitly",
                        decl.location,
                    )
                self._class_header(parent.name)
                parent_class = parent
            else:
                self._type_header(parent.name)
                interface = parent
            decl.parent_key = parent.name
        if parent_class is None and decl.key != STOREABLE_KEY:
            parent_class = self._storeable()
            self._class_header(STOREABLE_KEY)
        ct.complete(parent=parent_class, interface=interface)

    def _resolve_parent(self, texpr: NamedType, unknown: str) -> ClassType | TypeDeclType:
        symbol = self._lookup_name(texpr.name, texpr.location)
        if symbol is None or symbol.kind not in {"class", "type"}:
            hint = self._stdlib_import_hint(texpr.name) if symbol is None else None
            raise SemanticError(unknown, texpr.location, span=texpr.span, hint=hint)
        parent = self._resolve_type(texpr)
        assert isinstance(parent, (ClassType, TypeDeclType))
        return parent

    def _storeable(self) -> ClassType:
        """Storeable, the root of every class."""
        ns = self._load_file_module(STOREABLE_PATH)
        ct = self.class_types.get(STOREABLE_KEY)
        if ct is None:
            raise SemanticError("stdlib/core/storeable.vl must declare class Storeable", ns.decl.location)
        return ct

    def _check_class_members(self, decl: ClassDecl) -> None:
        seen_fields: set[str] = set()
        for fld in decl.fields:
            if fld.name == _IMPLICIT_RECEIVER_NAME:
                raise SemanticError(
                    f"class '{decl.name}': field name 'self' is reserved for the current object",
                    fld.location,
                    hint="use a distinct field name; 'self' is the implicit receiver inside class methods",
                )
            self._reject_unsupported_receiver_name(fld.name, f"class '{decl.name}': field", fld.location)
            if fld.name in seen_fields:
                raise SemanticError(f"class '{decl.name}': duplicate field '{fld.name}'", fld.location)
            seen_fields.add(fld.name)
        self._check_duplicate_methods(f"class '{decl.name}'", decl.methods)
        parent = self.class_types[decl.key].parent
        if parent is None:
            return
        for member in [*decl.fields, *decl.methods]:
            inherited = self._static_member(parent, member.name)
            static = "static" in member.tags
            if inherited is None and static:
                found = (self._find_method(parent, member.name) if isinstance(member, FunctionDecl)
                         else self._find_field(parent, member.name))
                if found is not None:
                    inherited = Symbol(name=member.name, type=U0, kind="member")
            if inherited is not None:
                raise SemanticError(
                    f"class '{decl.name}': '{member.name}' duplicates an inherited member",
                    member.location,
                    hint="a static member is not overridden and does not override; use a distinct name",
                )

    def _check_duplicate_methods(self, owner: str, methods: list[FunctionDecl]) -> None:
        seen_methods: set[str] = set()
        for method in methods:
            self._reject_unsupported_receiver_name(method.name, f"{owner}: method", method.location)
            if method.name in seen_methods:
                raise SemanticError(f"{owner}: duplicate method '{method.name}'", method.location)
            seen_methods.add(method.name)

    def _type_header(self, key: str) -> None:
        if key in self._headers_done:
            return
        if key in self._headers_active:
            self._raise_inheritance_cycle(self._headers_active[self._headers_active.index(key):])
        decl = self.type_decls[key]
        self._require(self._homes[id(decl)].ns.group, IMPORTED)
        self._headers_active.append(key)
        try:
            self._check_duplicate_methods(f"type '{decl.name}'", decl.methods)
            if decl.parent is not None:
                unknown = f"type '{decl.name}' extends unknown type '{type_spelling(decl.parent)}'"
                with self._at_home(decl):
                    parent = self._resolve_parent(decl.parent, unknown)
                if not isinstance(parent, TypeDeclType):
                    raise SemanticError(unknown, decl.location)
                self._type_header(parent.name)
                decl.parent_key = parent.name
                self.type_types[key].complete(parent=parent)
        finally:
            self._headers_active.pop()
        self._headers_done.add(key)

    def _raise_inheritance_cycle(self, cycle: list[str]) -> None:
        """Report a cycle of parents from the member with the smallest full path."""
        declarations = {key: self.class_decls.get(key) or self.type_decls[key] for key in cycle}
        start = cycle.index(min(cycle))
        cycle = cycle[start:] + cycle[:start]
        kind = "type " if cycle[0] in self.type_decls else ""
        names = [f"{kind}'{declarations[key].name}'" for key in cycle]
        listed = names[0] if len(names) == 1 else f"{', '.join(names[:-1])} and {names[-1]}"
        raise SemanticError(
            f"inheritance cycle detected involving {listed}",
            declarations[cycle[0]].location,
            hint="a class or type cannot be its own ancestor; break the cycle of parents",
        )

    def _ensure_ancestry(self, ty: VelaType) -> None:
        """Resolve the parents of a class or `type` (inside a pointer too) before a subtype test."""
        if isinstance(ty, (PtrType_, RefType)):
            self._ensure_ancestry(ty.inner)
        elif isinstance(ty, ClassType):
            self._class_header(ty.name)
        elif isinstance(ty, TypeDeclType):
            self._type_header(ty.name)

    def _subtype(self, source: VelaType, target: VelaType) -> bool:
        self._ensure_ancestry(source)
        return is_subtype(source, target)

    def is_subtype(self, class_name: str, ancestor: str) -> bool:
        """Whether class ``class_name`` is ``ancestor`` or derives from it (class or type)."""
        source = self.class_types.get(class_name)
        target = self.class_types.get(ancestor) or self.type_types.get(ancestor)
        return source is not None and target is not None and is_subtype(source, target)

    def class_parent(self, cls: ClassDecl) -> str | None:
        """The parent class: the declared one, else the Storeable root (also under a `type` parent)."""
        parent = self.class_types[cls.key].parent
        return parent.name if parent is not None else None

    @staticmethod
    def _ancestors(ty: ClassType | TypeDeclType) -> list[ClassType | TypeDeclType]:
        """``ty`` and its ancestors, nearest first: a class, its `type` chain, then its parent class."""
        chain: list[ClassType | TypeDeclType] = []
        current: ClassType | TypeDeclType | None = ty
        while current is not None:
            chain.append(current)
            if isinstance(current, ClassType):
                interface = current.interface
                while interface is not None:
                    chain.append(interface)
                    interface = interface.parent
            current = current.parent if isinstance(current, ClassType) else current.parent
        return chain

    def _type_chain(self, ty: TypeDeclType) -> list[TypeDecl]:
        """The `type` ``ty`` and the types it extends, from the root down."""
        self._type_header(ty.name)
        chain: list[TypeDecl] = []
        current: TypeDeclType | None = ty
        while current is not None:
            chain.append(self.type_decls[current.name])
            current = current.parent
        return chain[::-1]

    def _class_chain(self, ct: ClassType) -> list[ClassType]:
        """``ct`` and its ancestor classes, nearest first."""
        self._class_header(ct.name)
        chain: list[ClassType] = []
        current: ClassType | None = ct
        while current is not None:
            chain.append(current)
            current = current.parent
        return chain

    # ---------------------------------------------------------------- members

    def _class_fields(self, ct: ClassType) -> list[FieldInfo]:
        """The instance fields of ``ct``, inherited ones first."""
        fields = self._fields.get(ct.name)
        if fields is not None:
            return fields
        self._class_header(ct.name)
        decl = self.class_decls[ct.name]
        inherited = self._class_fields(ct.parent) if ct.parent is not None else []
        names = {info.name for info in inherited}
        own: list[FieldInfo] = []
        with self._at_home(decl):
            for fld in decl.fields:
                if "static" in fld.tags:
                    continue
                if fld.name in names:
                    raise SemanticError(
                        f"class '{decl.name}': field '{fld.name}' duplicates inherited field",
                        fld.location,
                        hint="use a distinct field name; inherited fields are already present",
                    )
                ty = self._resolve_type(fld.type_expr)
                self._check_storage(ty, f"field '{fld.name}'", fld.location, "field")
                fld.resolved_type = ty
                own.append(FieldInfo(fld.name, ty, ct.name, fld))
        fields = inherited + own
        self._fields[ct.name] = fields
        return fields

    def _find_field(self, ct: ClassType, name: str) -> FieldInfo | None:
        return next((info for info in self._class_fields(ct) if info.name == name), None)

    def _own_method(self, ty: ClassType | TypeDeclType, name: str) -> FunctionDecl | None:
        decl = self.class_decls.get(ty.name) or self.type_decls[ty.name]
        return next((m for m in decl.methods if m.name == name and "static" not in m.tags), None)

    def _methods(self, ty: ClassType | TypeDeclType) -> list[FunctionDecl]:
        """Instance methods callable on an object of class or `type` ``ty``, nearest first.

        A `type` sees its skeletons, those of the types it extends, and Storeable's methods.
        """
        if isinstance(ty, TypeDeclType):
            methods = [m for td in reversed(self._type_chain(ty)) for m in td.methods]
            return methods + self._methods(self._storeable())
        return [m for c in self._class_chain(ty) for m in self.class_decls[c.name].methods
                if "static" not in m.tags]

    def _find_method(self, ty: ClassType | TypeDeclType, name: str) -> FunctionDecl | None:
        return next((m for m in self._methods(ty) if m.name == name), None)

    def _static_member(self, ct: ClassType, name: str) -> Symbol | None:
        for current in self._class_chain(ct):
            member = self._static_members[current.name].get(name)
            if member is not None:
                return member
        return None

    def _static_member_names(self, ct: ClassType) -> list[str]:
        return [name for current in self._class_chain(ct) for name in self._static_members[current.name]]

    def effective_on_alloc(self, class_name: str | None) -> ClassDecl | None:
        """The class whose OnAlloc constructs ``class_name``: its own, else the nearest ancestor's."""
        if class_name is None:
            return None
        for current in self._class_chain(self.class_types[class_name]):
            decl = self.class_decls[current.name]
            if decl.on_alloc is not None:
                return decl
        return None

    def _on_alloc_params(self, class_name: str | None) -> tuple[list[str], list[VelaType]]:
        owner = self.effective_on_alloc(class_name)
        if owner is None or owner.on_alloc is None:
            return [], []
        _, params = self._signature(owner.on_alloc)
        return [p.name for p in owner.on_alloc.params], params

    def _has_on_free(self, ct: ClassType) -> bool:
        return any(self.class_decls[c.name].on_free is not None for c in self._class_chain(ct))

    def is_destructible(self, ty: VelaType) -> bool:
        """Whether objects of ``ty`` need destruction: OnFree in the chain or a destructible field."""
        if not isinstance(ty, ClassType):
            return False
        known = self._destructible.get(ty.name)
        if known is not None:
            return known
        # A class that contains itself is reported by its layout; stop the recursion here.
        self._destructible[ty.name] = False
        result = self._has_on_free(ty) or any(self.is_destructible(f.type) for f in self._class_fields(ty))
        self._destructible[ty.name] = result
        return result

    def _not_copyable_reason(self, ct: ClassType) -> str:
        if self._has_on_free(ct):
            return "it has OnFree"
        info = next(f for f in self._class_fields(ct) if self.is_destructible(f.type))
        return f"its field '{info.name}' is a {info.type}, which has OnFree"

    # ----------------------------------------------------------------- layout

    def _layout_phase(self, ns: Namespace) -> None:
        for node in ns.decl.body:
            if isinstance(node, ClassDecl) and not node.generic_params:
                self._layout(self.class_types[node.key])
            elif isinstance(node, TypeDecl):
                self.type_layout(node.key)

    def value_size(self, ty: VelaType) -> int:
        """Bytes a value of ``ty`` occupies: 1 for U8, I8 and B8, an object's size, else 2."""
        if isinstance(ty, ClassType):
            self._layout(ty)
            return ty.total_size
        if isinstance(ty, BoolType) or isinstance(ty, IntType) and ty.bits == 8:
            return 1
        return 2

    def _layout(self, ct: ClassType) -> None:
        """Field offsets, size and vtable of the concrete class ``ct``."""
        if ct.laid_out:
            return
        if ct.name in self._layout_active:
            raise self._contains_itself_error(ct)
        self._layout_active.append(ct.name)
        try:
            fields = self._class_fields(ct)
            decl = self.class_decls[ct.name]
            parent = ct.parent
            if parent is not None:
                self._layout(parent)
            offsets = dict(parent.offsets) if parent is not None else {}
            size = parent.total_size if parent is not None else 2
            for info in fields[len(parent.fields) if parent is not None else 0:]:
                offsets[info.name] = size
                size += self.value_size(info.type)
            self._validate_skeletons(decl)
            vtable = self._build_vtable(ct, size)
            ct.complete(
                fields=tuple((info.name, info.type) for info in fields),
                offsets=offsets,
                methods=tuple(m.name for m in decl.methods if "static" not in m.tags),
                vtable_index={entry.method_name: entry.slot_index for entry in vtable.entries},
                total_size=size,
                destructible=self.is_destructible(ct),
                laid_out=True,
            )
            self.vtables[ct.name] = vtable
        finally:
            self._layout_active.pop()

    def _contains_itself_error(self, ct: ClassType) -> SemanticError:
        return SemanticError(
            f"class {ct} contains itself; use Ptr<{ct}>",
            self.class_decls[ct.name].location,
            hint="a field of a class type holds the whole object; a pointer breaks the cycle",
        )

    def _check_contains_itself(self, ct: ClassType) -> None:
        seen: set[str] = set()
        pending = [ct]
        while pending:
            for info in self._class_fields(pending.pop()):
                if not isinstance(info.type, ClassType):
                    continue
                if info.type.name == ct.name:
                    raise self._contains_itself_error(ct)
                if info.type.name not in seen:
                    seen.add(info.type.name)
                    pending.append(info.type)

    def _validate_skeletons(self, cls: ClassDecl) -> None:
        """A class whose parent is a `type` implements every skeleton of the type chain."""
        interface = self.class_types[cls.key].interface
        if interface is None:
            return
        implemented = {m.name for m in cls.methods if "static" not in m.tags}
        for td in self._type_chain(interface):
            for method in td.methods:
                if method.name not in implemented:
                    raise SemanticError(
                        f"class '{cls.name}' must implement skeleton method '{method.name}' "
                        f"from type '{td.name}'",
                        cls.location,
                    )

    def _build_vtable(self, ct: ClassType, size: int) -> VtableInfo:
        """The parent's slots, then the `type` chain's skeletons, then the class's own methods."""
        entries: list[VtableEntry] = []
        if ct.parent is not None:
            entries = [VtableEntry(e.method_name, e.mangled_name, e.slot_index)
                       for e in self.vtables[ct.parent.name].entries]
        if ct.interface is not None:
            for td in self._type_chain(ct.interface):
                for method in td.methods:
                    if all(e.method_name != method.name for e in entries):
                        entries.append(VtableEntry(method.name, method.key, len(entries)))
        for method in self.class_decls[ct.name].methods:
            if "static" in method.tags:
                continue
            existing = next((e for e in entries if e.method_name == method.name), None)
            if existing is not None:
                existing.mangled_name = method.key
            else:
                entries.append(VtableEntry(method.name, method.key, len(entries)))
        destroy = (VtableEntry(DESTROY_METHOD, f"{ct.name}.{DESTROY_METHOD}", DESTROY_SLOT)
                   if self.is_destructible(ct) else None)
        return VtableInfo(class_name=ct.name, entries=entries, class_size=size, destroy=destroy)

    def type_layout(self, key: str) -> VtableInfo:
        """Slots seen through a `type`: Storeable's, then the skeletons of the type chain from its root."""
        layout = self.type_layouts.get(key)
        if layout is not None:
            return layout
        storeable = self._storeable()
        self._layout(storeable)
        entries = [VtableEntry(e.method_name, e.mangled_name, e.slot_index)
                   for e in self.vtables[STOREABLE_KEY].entries]
        for td in self._type_chain(self.type_types[key]):
            for method in td.methods:
                if all(e.method_name != method.name for e in entries):
                    entries.append(VtableEntry(method.name, method.key, len(entries)))
        layout = VtableInfo(class_name=key, entries=entries, class_size=0)
        self.type_layouts[key] = layout
        return layout

    # --------------------------------------------------------------- generics

    def _identity_args(self, template_key: str) -> tuple[VelaType, ...]:
        template, _ = self._templates[template_key]
        return tuple(TypeParamType(p.name, template_key, self._bound(template_key, p))
                     for p in template.generic_params)

    def _bound(self, template_key: str, param: GenericParam) -> ClassType | TypeDeclType | None:
        cache_key = (template_key, param.name)
        if cache_key in self._bounds:
            return self._bounds[cache_key]
        bound: ClassType | TypeDeclType | None = None
        if param.bound is not None:
            template, ns = self._templates[template_key]
            self._require(ns.group, IMPORTED)
            saved = self._save_context()
            self._enter_namespace(ns)
            try:
                symbol = self._lookup_name(param.bound, param.location)
            finally:
                self._restore_context(saved)
            if (symbol is None or symbol.kind not in {"class", "type"}
                    or getattr(symbol.declaration, "generic_params", None)):
                raise SemanticError(
                    f"the bound of {param.name} in {template.name} must be a class or a type, "
                    f"got '{param.bound}'",
                    param.location,
                )
            bound = symbol.type
        self._bounds[cache_key] = bound
        return bound

    @staticmethod
    def _has_type_params(ty: VelaType) -> bool:
        if isinstance(ty, TypeParamType):
            return True
        if isinstance(ty, (PtrType_, RefType)):
            return TypeChecker._has_type_params(ty.inner)
        return isinstance(ty, ClassType) and any(TypeChecker._has_type_params(a) for a in ty.args)

    @staticmethod
    def _type_key(ty: VelaType) -> str:
        """A type's identity in an instance key: full paths, as in `Array<app::P>`."""
        if isinstance(ty, (ClassType, TypeDeclType)):
            return ty.name
        if isinstance(ty, PtrType_):
            return f"Ptr<{TypeChecker._type_key(ty.inner)}>"
        if isinstance(ty, RefType):
            return f"Ref<{TypeChecker._type_key(ty.inner)}>"
        if isinstance(ty, TypeParamType):
            return f"{ty.owner}.{ty.name}"
        return str(ty)

    def _satisfies(self, arg: VelaType, bound: ClassType | TypeDeclType) -> bool:
        """`T : B` holds for a class deriving from B and for `Ptr<X>` with X deriving from B."""
        if isinstance(arg, PtrType_):
            arg = arg.inner
        if isinstance(arg, TypeParamType):
            # An unbounded parameter is checked when its instance is concrete.
            return arg.bound is None or self._subtype(arg.bound, bound)
        return isinstance(arg, (ClassType, TypeDeclType)) and self._subtype(arg, bound)

    def _class_instance(self, template_key: str, arg_exprs: list[TypeExpr],
                        location: SourceLocation | None) -> ClassType:
        template, _ = self._templates[template_key]
        self._check_type_arg_count(template.name, len(template.generic_params), len(arg_exprs), location)
        args = tuple(self._type_argument(texpr) for texpr in arg_exprs)
        return self.class_types[self._instantiate(template_key, args, location).key]

    @staticmethod
    def _check_type_arg_count(name: str, expected: int, actual: int, location: SourceLocation | None) -> None:
        if expected != actual:
            raise SemanticError(
                f"{name} expects {expected} type argument{'s' if expected != 1 else ''}, got {actual}",
                location,
                hint="write one type argument for each type parameter",
            )

    def _instantiate(self, template_key: str, args: tuple[VelaType, ...],
                     site: SourceLocation | None) -> Instance:
        """The instance of a generic class or function for ``args``, created once per key."""
        template, ns = self._templates[template_key]
        params = template.generic_params
        identity = all(isinstance(a, TypeParamType) and a.owner == template_key and a.name == p.name
                       for a, p in zip(args, params))
        key = template_key if identity else f"{template_key}<{', '.join(self._type_key(a) for a in args)}>"
        existing = self._instances.get(key)
        if existing is not None:
            return existing
        if not identity:
            for param, arg in zip(params, args):
                bound = self._bound(template_key, param)
                if bound is not None and not self._satisfies(arg, bound):
                    raise InstantiationError(
                        f"'{arg}' does not satisfy the bound {bound} of {param.name} in {template.name}",
                        site,
                        hint=f"use a class derived from {bound}, or a Ptr to one",
                    )
        display = f"{template.name}<{', '.join(str(a) for a in args)}>"
        outer = self._current_instance
        chain = (outer.chain if outer is not None else ()) + (display,)
        root_site = outer.site if outer is not None and not outer.identity else site
        if len(chain) > MAX_INSTANTIATION_DEPTH:
            raise InstantiationError(
                f"generic instantiation nested more than {MAX_INSTANTIATION_DEPTH} levels: {' -> '.join(chain)}",
                root_site,
                hint="each instance names a deeper one; break the recursion of type arguments",
            )
        decl = copy.deepcopy(template)
        scope = Scope(parent=ns.scope, name=display, depth=ns.scope.depth + 1)
        for param, arg in zip(params, args):
            scope.define(param.name, Symbol(name=param.name, type=arg, kind="typeparam"))
        abstract = any(self._has_type_params(a) for a in args)
        instance = Instance(key, template_key, args, decl, scope, ns, display, abstract, identity, chain, root_site)
        self._instances[key] = instance
        home = _Home(scope, ns, instance)
        if isinstance(decl, ClassDecl):
            process_tags(decl)
            ct = self._register_class(decl, key, display, home)
            ct.complete(template=template_key, args=args)
            if abstract:
                self.abstract_classes.add(key)
            self._class_header(key)
        else:
            decl.key = key
            self._homes[id(decl)] = home
        if identity or not abstract:
            self._pending_instances.append(instance)
        return instance

    def _drain_instances(self) -> None:
        while self._pending_instances:
            self._check_instance(self._pending_instances.pop(0))

    def _check_instance(self, instance: Instance) -> None:
        if instance.checked:
            return
        instance.checked = True
        identity = self._instances.get(instance.template)
        if identity is not None and identity is not instance:
            self._check_instance(identity)
        try:
            if isinstance(instance.decl, ClassDecl):
                if not instance.abstract:
                    self._layout(self.class_types[instance.key])
                self._check_class(instance.decl)
            else:
                self._check_function(instance.decl)
                if not instance.abstract:
                    self.functions.append(instance.decl)
        except InstantiationError:
            raise
        except SemanticError as exc:
            if instance.abstract:
                raise
            raise InstantiationError(
                f"{instance.display} cannot be instantiated: {exc.message}",
                instance.site,
                hint=exc.diagnostic.hint,
            ) from exc

    # ------------------------------------------------------------------ types

    def _resolve_type(self, texpr: TypeExpr | None, *, self_ok: bool = False) -> VelaType:
        if texpr is None:
            return U0
        cached = self._resolved_types.get(id(texpr))
        if cached is not None:
            return cached[1]
        assert isinstance(texpr, NamedType)
        resolved = self._resolve_named(texpr, self_ok)
        self._resolved_types[id(texpr)] = (texpr, resolved)
        return resolved

    def _resolve_named(self, texpr: NamedType, self_ok: bool) -> VelaType:
        if texpr.name == _SELF_TYPE_NAME:
            if not self_ok:
                raise SemanticError(
                    "Self can only appear in the return type of a method",
                    texpr.location,
                    span=texpr.span,
                    hint="write the class name",
                )
            self._check_type_arg_count("Self", 0, len(texpr.args), texpr.location)
            return SELF
        symbol = self._lookup_name(texpr.name, texpr.location)
        kind = symbol.kind if symbol is not None else None
        if kind == "primitive":
            key = symbol.declaration.key
            if key in PRIMITIVES:
                self._check_type_arg_count(texpr.name, 0, len(texpr.args), texpr.location)
                return PRIMITIVES[key]
            self._check_type_arg_count(texpr.name, 1, len(texpr.args), texpr.location)
            if key == PTR_KEY:
                return PtrType_(self._type_argument(texpr.args[0], pointee=True, self_ok=self_ok))
            inner = self._type_argument(texpr.args[0], pointee=True, self_ok=self_ok)
            ref_param = self._templates[REF_KEY][0].generic_params[0]
            bound = self._bound(REF_KEY, ref_param)
            # A `type` refers to objects of the classes that implement it, so it qualifies too.
            # `Ref<T>` of a generic body is checked again in each concrete instance.
            if not isinstance(inner, (ClassType, TypeDeclType, TypeParamType, SelfType)):
                raise SemanticError(
                    f"'{inner}' does not satisfy the bound {bound} of {ref_param.name} in Ref",
                    texpr.location,
                    span=texpr.span,
                    hint="Ref refers to objects of a class or a type; use Ptr for other values",
                )
            return RefType(inner)
        if kind == "class":
            declaration = symbol.declaration
            if declaration.generic_params and declaration.key in self._templates:
                return self._class_instance(declaration.key, texpr.args, texpr.location)
            self._check_type_arg_count(texpr.name, 0, len(texpr.args), texpr.location)
            return symbol.type
        if kind in {"type", "typeparam"}:
            self._check_type_arg_count(texpr.name, 0, len(texpr.args), texpr.location)
            return symbol.type
        if kind == "alias":
            self._check_type_arg_count(texpr.name, 0, len(texpr.args), texpr.location)
            declaration = symbol.declaration
            target = self._resolve_alias(declaration) if id(declaration) in self._pending_aliases else symbol.type
            return spelled(target, texpr.name)
        raise SemanticError(
            f"unknown type '{texpr.name}'",
            texpr.location,
            span=texpr.span,
            hint=self._stdlib_import_hint(texpr.name)
            or "use a primitive type, class name, type declaration, alias, or Ptr<T>",
        )

    def _type_argument(self, texpr: TypeExpr, *, pointee: bool = False, self_ok: bool = False) -> VelaType:
        """A type argument: never a Ref; U0 and `type` names only as the pointee of Ptr or Ref."""
        ty = self._resolve_type(texpr, self_ok=self_ok)
        if isinstance(ty, RefType):
            raise SemanticError(f"{ty} cannot be a type argument; use Ptr<{ty.inner}>", texpr.location,
                                span=texpr.span, hint="a Ref lives only in locals, parameters and returns")
        if pointee:
            return ty
        if isinstance(ty, VoidType):
            raise SemanticError("U0 cannot be a type argument; use Ptr<U0>", texpr.location, span=texpr.span)
        if isinstance(ty, TypeDeclType):
            raise SemanticError(f"'{ty}' is a type and cannot be a type argument; use Ptr<{ty}>",
                                texpr.location, span=texpr.span, hint="a type has no size")
        return ty

    def _stdlib_import_hint(self, name: str) -> str | None:
        return import_suggestion(name, Path(self._resolver().stdlib_root))

    def _resolve_alias(self, declaration: AliasDecl) -> VelaType:
        """Resolve an alias in its own module, once; later uses read its symbol."""
        pending = self._pending_aliases.get(id(declaration))
        if pending is None:
            raise SemanticError(f"alias '{declaration.name}' is already resolved", declaration.location)
        _, ns, symbol = pending
        # The target is spelled with the names the alias's module imports.
        self._require(ns.group, IMPORTED)
        if id(declaration) in self._active_aliases:
            # Report the whole cycle from its smallest path: the same error
            # whichever alias the resolution started from.
            active = list(self._active_aliases)
            cycle = [self._active_aliases[key] for key in active[active.index(id(declaration)):]]
            start = min(range(len(cycle)), key=lambda i: f"{cycle[i][1].key}::{cycle[i][0].name}")
            cycle = cycle[start:] + cycle[:start]
            names = [f"'{alias.name}'" for alias, _ in cycle]
            listed = names[0] if len(names) == 1 else f"{', '.join(names[:-1])} and {names[-1]}"
            raise SemanticError(
                f"cyclic alias involving {listed}",
                cycle[0][0].location,
                hint="break the alias cycle by naming a concrete type",
            )
        self._active_aliases[id(declaration)] = (declaration, ns)
        saved = self._save_context()
        self._enter_namespace(ns)
        try:
            resolved = self._resolve_type(declaration.target_type)
        finally:
            self._restore_context(saved)
            del self._active_aliases[id(declaration)]
        self.aliases[f"{ns.key}::{declaration.name}"] = resolved
        symbol.type = resolved
        del self._pending_aliases[id(declaration)]
        return resolved

    def _check_storage(self, ty: VelaType, subject: str, location: SourceLocation | None, position: str) -> None:
        """Where a value of ``ty`` may live: position is field, global, local, param or return."""
        if isinstance(ty, VoidType) and position != "return":
            raise SemanticError(f"{subject} cannot have type U0", location,
                                hint="use U0 only as a function return type or inside Ptr<U0>")
        if isinstance(ty, TypeDeclType):
            raise SemanticError(f"a type has no size; use Ref<{ty}> or Ptr<{ty}>", location,
                                hint=f"{subject} needs a value of known size")
        if isinstance(ty, RefType) and position in {"field", "global"}:
            where = "a field" if position == "field" else "a global variable"
            raise SemanticError(f"{where} cannot have type {ty}; use Ptr<{ty.inner}>", location,
                                hint="a Ref lives only in locals, parameters and returns")

    def _signature(self, fn: FunctionDecl) -> tuple[VelaType, list[VelaType]]:
        """Return and parameter types of ``fn``, resolved in its declaration's home."""
        known = self._signatures.get(id(fn))
        if known is not None:
            return known
        method = fn.owner_key is not None and fn.name not in {"OnAlloc", "OnFree"}
        with self._at_home(fn):
            ret = self._resolve_type(fn.return_type, self_ok=method and "static" not in fn.tags)
            self._check_storage(ret, f"the return type of '{fn.name}'", fn.location, "return")
            params: list[VelaType] = []
            for param in fn.params:
                self._reject_unsupported_receiver_name(param.name, f"function '{fn.name}': parameter",
                                                       param.location)
                pty = self._resolve_type(param.type_expr)
                self._check_storage(pty, f"parameter '{param.name}'", param.location, "param")
                param.resolved_type = pty
                params.append(pty)
        fn.resolved_return = ret
        signature = (ret, params)
        self._signatures[id(fn)] = signature
        return signature

    def signature(self, fn: FunctionDecl) -> tuple[VelaType, list[VelaType]]:
        return self._signature(fn)

    def _var_type(self, decl: VarDecl) -> VelaType:
        """Type of a module variable or a static field, resolved in its home."""
        known = self._var_types.get(id(decl))
        if known is not None:
            return known
        with self._at_home(decl):
            ty = self._resolve_type(decl.type_expr)
        subject = f"static field '{decl.name}'" if "static" in decl.tags else f"global variable '{decl.name}'"
        self._check_storage(ty, subject, decl.location, "global")
        decl.resolved_type = ty
        self._var_types[id(decl)] = ty
        return ty

    # ------------------------------------------------------------- signatures

    def _signature_phase(self, ns: Namespace) -> None:
        mod = ns.decl
        for node in mod.body:
            if isinstance(node, AliasDecl) and id(node) in self._pending_aliases:
                self._resolve_alias(node)
        # Resolve every callable signature in its declaration's module, even
        # when a method is called before its body is visited or inherited by
        # a consumer that cannot name its private dependency types.
        for node in mod.body:
            if isinstance(node, FunctionDecl) and not node.generic_params:
                self._signature(node)
                self.functions.append(node)
            elif isinstance(node, ClassDecl) and not node.generic_params:
                for fn in [*node.methods, *(hook for hook in (node.on_alloc, node.on_free) if hook)]:
                    self._signature(fn)
                for fld in node.fields:
                    if "static" in fld.tags:
                        self._var_type(fld)
            elif isinstance(node, TypeDecl):
                for method in node.methods:
                    self._signature(method)
            elif isinstance(node, VarDecl):
                ns.members[node.name].type = self._var_type(node)

    # ------------------------------------------------------------------ bodies

    def _body_phase(self, ns: Namespace) -> None:
        for node in ns.decl.body:
            if isinstance(node, FunctionDecl) and not node.generic_params:
                self._check_function(node)
            elif isinstance(node, ClassDecl) and not node.generic_params:
                self._check_class(node)
            elif isinstance(node, VarDecl):
                self._check_global(node)

    def _check_duplicate_top_level_declarations(self, mod: ModuleDecl) -> None:
        seen: dict[str, str] = {}
        for node in mod.body:
            if not isinstance(node, _MEMBER_KINDS):
                continue
            name = node.name
            kind = self._decl_kind(node)
            self._reject_unsupported_receiver_name(name, f"top-level {kind}", getattr(node, "location", None))
            if name == _SELF_TYPE_NAME:
                raise SemanticError(
                    "'Self' is a reserved type name",
                    getattr(node, "location", None),
                    hint="Self stands for the class of the receiver in a method's return type; rename the declaration",
                )
            if name.startswith("__") and not isinstance(node, ModuleDecl):
                raise SemanticError(
                    f"top-level declaration '{name}' uses reserved internal prefix '__'",
                    getattr(node, "location", None),
                    hint="rename the declaration; labels beginning with '__' are reserved for generated CPU code",
                )
            if name in seen:
                if "module" in (kind, seen[name]):
                    raise SemanticError(
                        f"'{name}' is declared both as a module and as a "
                        f"{kind if kind != 'module' else seen[name]} in module '{mod.name}'",
                        getattr(node, "location", None),
                        hint="a module and another declaration of one module cannot share a name",
                    )
                raise SemanticError(
                    f"duplicate top-level declaration '{name}'",
                    getattr(node, "location", None),
                    hint=f"'{name}' was already declared as a {seen[name]} in this module",
                )
            seen[name] = kind

    @staticmethod
    def _decl_kind(node: ASTNode) -> str:
        kinds = {AliasDecl: "alias", ClassDecl: "class", TypeDecl: "type", FunctionDecl: "function",
                 VarDecl: "variable", ModuleDecl: "module", PrimitiveDecl: "primitive"}
        return kinds.get(type(node), "declaration")

    def _reject_unsupported_receiver_name(
        self,
        name: str,
        subject: str,
        location: SourceLocation | None,
        span: SourceSpan | None = None,
    ) -> None:
        if name != _UNSUPPORTED_RECEIVER_NAME:
            return
        raise SemanticError(
            f"{subject} name 'this' is reserved; use 'self' for the current object",
            location,
            span=span,
            hint="'self' is the implicit receiver inside class methods; 'this' is not part of Vela",
        )

    def _check_global(self, node: VarDecl) -> None:
        """A module variable or static field: a static initializer, built before main for objects."""
        ty = self._var_type(node)
        if node.initializer is not None:
            self._check_conversion(ty, node.initializer, "init")
            self._reject_temporary_address("stores", node.initializer)
            self._require_static_initializer(node, ty)
        if self._current_instance is None or not self._current_instance.abstract:
            self.globals.append((node.key, ty, node.initializer))
            self._global_groups[node.key] = self._homes[id(node)].ns.group

    def _require_static_initializer(self, node: VarDecl, ty: VelaType) -> None:
        init = node.initializer
        if isinstance(ty, TypeParamType):
            return
        if isinstance(ty, ClassType):
            if self._is_static_literal(init):
                return
            if (isinstance(init, CallExpr) and init.intrinsic == INIT_KEY and init.type_values == [ty]
                    and all(self._is_static_literal(arg.value) for arg in init.args)):
                return
            raise SemanticError(
                f"global initializer for '{node.name}' must be Init<{ty}>(...) with static literal "
                "arguments, or a static literal",
                getattr(init, "location", None),
                span=self._expr_span(init),
                hint="build other objects inside a function",
            )
        static = (isinstance(init, NullLiteral) if isinstance(ty, PtrType_)
                  else isinstance(init, BoolLiteral) if isinstance(ty, BoolType)
                  else self._float_literal_value(init) is not None if isinstance(ty, FloatType)
                  else self._int_literal_value(init) is not None)
        if not static:
            raise SemanticError(
                f"global initializer for '{node.name}' must be a static literal",
                getattr(init, "location", None),
                span=self._expr_span(init),
                hint="use an integer, char, float, true, false or null literal; initialize dynamic values in a function",
            )

    def _is_static_literal(self, expr: Expr | None) -> bool:
        if isinstance(expr, (IntLiteral, FloatLiteral, CharLiteral, StringLiteral, BoolLiteral, NullLiteral)):
            return True
        return isinstance(expr, UnaryExpr) and expr.op == "-" and isinstance(expr.operand, (IntLiteral, FloatLiteral))

    def _check_class(self, cls: ClassDecl) -> None:
        ct = self.class_types[cls.key]
        with self._at_home(cls):
            self._class_header(cls.key)
            self._current_class = cls.key
            self.scopes.push(cls.name)
            try:
                self._check_contains_itself(ct)
                self._validate_skeletons(cls)
                # Fields and static members are reached by name inside the class.
                for info in self._class_fields(ct):
                    self.scopes.define(info.name, Symbol(
                        name=info.name, type=info.type, kind="var", class_name=info.owner,
                        visible=self._field_is_public(info.decl), owner=self._namespace_of(info.owner),
                        declaration=info.decl,
                    ))
                for current in reversed(self._class_chain(ct)):
                    for name, member in self._static_members[current.name].items():
                        self.scopes.current.bind(name, member)
                self._check_class_method_overrides(cls)
                self._check_skeleton_signatures(cls)
                for fld in cls.fields:
                    if "static" in fld.tags:
                        self._check_global(fld)
                for hook in (cls.on_alloc, cls.on_free):
                    if hook is not None:
                        self._check_function(hook, in_class=True)
                for method in cls.methods:
                    self._check_function(method, in_class=True)
            finally:
                self.scopes.pop()

    def _check_class_method_overrides(self, cls: ClassDecl) -> None:
        parent = self.class_types[cls.key].parent
        if parent is None:
            return
        for method in cls.methods:
            if "static" in method.tags:
                continue
            parent_method = self._find_method(parent, method.name)
            if parent_method is None:
                continue
            parent_owner = parent_method.owner_key
            if not self._method_is_public(parent_method) and not self._sees_privates_of(
                    self._namespace_of(parent_owner)):
                # It would silently take over the slot of a method this module cannot see.
                raise SemanticError(
                    f"method '{method.name}' of class '{cls.name}' has the name of the private method "
                    f"'{parent_method.name}' of class {self._class_display(parent_owner)}, "
                    f"which module '{self._current_ns.key}' cannot see",
                    method.location,
                    hint="rename the method, or mark the parent's method [[visible]]",
                )
            expected = self._signature(parent_method)
            if self._signature(method) == expected:
                continue
            raise SemanticError(
                f"class '{cls.name}' method '{method.name}' must match inherited "
                f"signature {expected[0]}({', '.join(str(p) for p in expected[1])})",
                method.location,
                hint="overridden methods must keep the same return type and parameter types",
            )

    def _check_skeleton_signatures(self, cls: ClassDecl) -> None:
        interface = self.class_types[cls.key].interface
        if interface is None:
            return
        methods = {method.name: method for method in cls.methods if "static" not in method.tags}
        for td in self._type_chain(interface):
            for skeleton in td.methods:
                impl = methods.get(skeleton.name)
                if impl is None:
                    continue
                expected = self._signature(skeleton)
                if self._signature(impl) == expected:
                    continue
                raise SemanticError(
                    f"class '{cls.name}' method '{impl.name}' must match skeleton "
                    f"signature {expected[0]}({', '.join(str(p) for p in expected[1])}) "
                    f"from type '{td.name}'",
                    impl.location,
                    hint="use the same return type and parameter types as the skeleton method",
                )

    def _check_function(self, fn: FunctionDecl, *, in_class: bool = False) -> None:
        if not fn.has_body or fn.is_skeleton:
            return
        ret, params = self._signature(fn)
        if in_class:
            self._check_function_body(fn, ret, params)
            return
        with self._at_home(fn):
            self._check_function_body(fn, ret, params)

    def _check_function_body(self, fn: FunctionDecl, ret: VelaType, params: list[VelaType]) -> None:
        saved = (self._current_func, self._current_static, self._local_addresses)
        self._current_func = fn
        self._current_static = "static" in fn.tags
        self._local_addresses = {}
        self.scopes.push(fn.name)
        try:
            if self._current_class is not None:
                if self._current_static:
                    self._hide_instance_members()
                else:
                    self.scopes.define(_IMPLICIT_RECEIVER_NAME, Symbol(
                        name=_IMPLICIT_RECEIVER_NAME, type=RefType(SELF), kind="param", declaration=fn,
                    ))
            seen_params: set[str] = set()
            for param, pty in zip(fn.params, params):
                if self._current_class is not None and param.name == _IMPLICIT_RECEIVER_NAME:
                    raise SemanticError(
                        f"function '{fn.name}': parameter name 'self' is reserved for the current object",
                        param.location,
                        hint="rename the parameter; 'self' is the implicit receiver inside class methods",
                    )
                if param.name in seen_params:
                    raise SemanticError(f"function '{fn.name}': duplicate parameter '{param.name}'", param.location)
                seen_params.add(param.name)
                self.scopes.define(param.name, Symbol(name=param.name, type=pty, kind="param", declaration=param))
            current_class = self.class_decls.get(self._current_class) if self._current_class else None
            if current_class is not None and fn is current_class.on_alloc:
                self._check_base_initializer(current_class, fn)
            for stmt in fn.body:
                self._check_stmt(stmt)
            if not isinstance(ret, VoidType) and not self._block_always_returns(fn.body):
                raise SemanticError(
                    f"function '{fn.name}' must return {ret} on all paths",
                    fn.location,
                    hint="add a return statement or change the function return type to U0",
                )
        finally:
            self.scopes.pop()
            self._current_func, self._current_static, self._local_addresses = saved

    def _hide_instance_members(self) -> None:
        """In a static method, `self` and instance members name nothing: report them."""
        ct = self.class_types[self._current_class]
        names = {info.name for info in self._class_fields(ct)} | {m.name for m in self._methods(ct)}
        for name in [_IMPLICIT_RECEIVER_NAME, *sorted(names)]:
            self.scopes.define(name, Symbol(name=name, type=U0, kind="noself"))

    def _check_base_initializer(self, cls: ClassDecl, on_alloc: FunctionDecl) -> None:
        """Validate how an OnAlloc passes arguments to its direct parent's OnAlloc."""
        ct = self.class_types[cls.key]
        parent = ct.parent if cls.parent_key in self.class_decls else None
        initializer = on_alloc.base_init
        if initializer is None:
            names, params = self._on_alloc_params(parent.name) if parent is not None else ([], [])
            if params:
                expected = ", ".join(f"{name}: {ty}" for name, ty in zip(names, params))
                raise SemanticError(
                    f"OnAlloc of class '{cls.name}' requires an initializer for its parent: "
                    f": {type_spelling(cls.parent)}({expected})",
                    on_alloc.location,
                    hint="write the initializer between the parameter list and the body",
                )
            return
        if parent is None:
            reason = (
                f"'{cls.name}' extends type '{type_spelling(cls.parent)}'" if cls.parent_key in self.type_decls
                else f"'{cls.name}' has no explicit parent"
            )
            raise SemanticError(
                f"OnAlloc initializer requires an explicit parent class; {reason}",
                initializer.location,
                hint="remove the initializer; only a parent class has an OnAlloc to call",
            )
        symbol = self._lookup_name(initializer.parent_type.name, initializer.location)
        named = self._resolve_type(initializer.parent_type) if symbol is not None and symbol.kind == "class" else None
        if named != parent:
            raise SemanticError(
                f"OnAlloc initializer names '{initializer.class_name}'; "
                f"the direct parent class '{type_spelling(cls.parent)}' must be initialized here",
                initializer.location,
                hint=f"write : {type_spelling(cls.parent)}(...)",
            )
        initializer.class_key = parent.name
        names, params = self._on_alloc_params(parent.name)
        self._check_call_arguments(initializer.class_name, names, params, initializer.args, initializer)

    # -------------------------------------------------------------- statements

    def _block_always_returns(self, stmts: list[Stmt]) -> bool:
        return any(self._stmt_always_returns(stmt) for stmt in stmts)

    def _stmt_always_returns(self, stmt: Stmt) -> bool:
        if isinstance(stmt, ReturnStmt):
            return True
        if isinstance(stmt, IfStmt):
            return (
                bool(stmt.then_body)
                and bool(stmt.else_body)
                and self._block_always_returns(stmt.then_body)
                and self._block_always_returns(stmt.else_body)
            )
        if isinstance(stmt, WhileStmt):
            return self._is_true(stmt.condition) and self._block_always_returns(stmt.body)
        if isinstance(stmt, ForStmt):
            return (stmt.condition is None or self._is_true(stmt.condition)) and self._block_always_returns(stmt.body)
        return False

    @staticmethod
    def _is_true(expr: Expr | None) -> bool:
        return isinstance(expr, BoolLiteral) and expr.value

    def _check_stmt(self, stmt: Stmt) -> None:
        if isinstance(stmt, VarDecl):
            self._check_local_var(stmt)
        elif isinstance(stmt, Assignment):
            self._check_assignment(stmt)
        elif isinstance(stmt, ReturnStmt):
            self._check_return(stmt)
        elif isinstance(stmt, IfStmt):
            self._check_condition(stmt.condition)
            self._check_scoped_statements(stmt.then_body, "if")
            self._check_scoped_statements(stmt.else_body, "else")
        elif isinstance(stmt, ForStmt):
            self.scopes.push("for")
            try:
                if stmt.init:
                    self._check_stmt(stmt.init)
                if stmt.condition:
                    self._check_condition(stmt.condition)
                if stmt.update:
                    self._check_stmt(stmt.update)
                for s in stmt.body:
                    self._check_stmt(s)
            finally:
                self.scopes.pop()
        elif isinstance(stmt, WhileStmt):
            self._check_condition(stmt.condition)
            self._check_scoped_statements(stmt.body, "while")
        elif isinstance(stmt, ExprStmt):
            if stmt.expr:
                self._warn_unused_value(stmt.expr, self._check_expr(stmt.expr))
        elif isinstance(stmt, AsmBlock):
            self._check_asm_block(stmt)

    def _check_scoped_statements(self, statements: list[Stmt], name: str) -> None:
        self.scopes.push(name)
        try:
            for statement in statements:
                self._check_stmt(statement)
        finally:
            self.scopes.pop()

    def _check_condition(self, expr: Expr | None) -> None:
        ty = self._check_expr(expr)
        if not isinstance(ty, BoolType):
            raise SemanticError(
                f"condition must be B8, got {ty}",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint="compare the value, as in x != 0",
            )

    def _check_local_var(self, stmt: VarDecl) -> None:
        if self._current_class is not None and stmt.name == _IMPLICIT_RECEIVER_NAME:
            raise SemanticError(
                "local variable name 'self' is reserved for the current object",
                stmt.location,
                hint="rename the local; 'self' is the implicit receiver inside class methods",
            )
        self._reject_unsupported_receiver_name(stmt.name, "local variable", stmt.location)
        ty = self._resolve_type(stmt.type_expr)
        self._check_storage(ty, f"local variable '{stmt.name}'", stmt.location, "local")
        stmt.resolved_type = ty
        origin = None
        if stmt.initializer is not None:
            self._check_conversion(ty, stmt.initializer, "init")
            self._reject_temporary_address("stores", stmt.initializer)
            origin = self._local_address(stmt.initializer)
        elif isinstance(ty, RefType):
            raise SemanticError(f"a {ty} variable needs an initializer", stmt.location,
                                hint="a Ref is never null; initialize it, for example with x.Reference()")
        if self.scopes.current.lookup_local(stmt.name) is not None:
            raise SemanticError(
                f"duplicate local declaration '{stmt.name}'",
                stmt.location,
                hint=f"'{stmt.name}' is already declared in this scope",
            )
        symbol = Symbol(name=stmt.name, type=ty, kind="var", declaration=stmt)
        self.scopes.define(stmt.name, symbol)
        if origin is not None:
            self._local_addresses[id(symbol)] = origin

    def _check_assignment(self, stmt: Assignment) -> None:
        target = stmt.target
        if not isinstance(target, (IdentifierExpr, DerefExpr, FieldAccessExpr, IndexExpr)):
            raise SemanticError(
                f"assignment '{stmt.op}' requires an assignable target",
                getattr(target, "location", None),
                span=self._expr_span(target),
                hint="assign to a variable, field, pointer dereference, or indexed pointer element",
            )
        target_ty = self._check_expr(target)
        if isinstance(target, FieldAccessExpr) and self._is_temporary_object(self._object_root(target)):
            raise SemanticError(
                "cannot assign to a field of a temporary object",
                getattr(target, "location", None),
                span=self._expr_span(target),
                hint="store the object in a variable first",
            )
        if stmt.op != "=":
            if is_object(target_ty) or isinstance(target_ty, TypeParamType):
                raise SemanticError(
                    f"operator '{stmt.op}' cannot be applied to a {target_ty} object",
                    stmt.location,
                    span=self._expr_span(target),
                    hint="assign a whole object with '='",
                )
            if not target_ty.is_numeric():
                raise SemanticError(
                    f"operator '{stmt.op}' requires a numeric target, got {target_ty}",
                    stmt.location,
                    span=self._expr_span(target),
                    hint="compound assignment is integer and F16 arithmetic",
                )
        self._check_conversion(target_ty, stmt.value, "assign")
        self._reject_temporary_address("stores", stmt.value)
        origin = self._local_address(stmt.value)
        if origin is None:
            return
        if isinstance(target, IdentifierExpr) and target.ref_kind in {"local", "param"}:
            symbol = self._lookup_name(target.name, target.location)
            self._local_addresses[id(symbol)] = origin
        elif not self._is_local_place(target):
            raise self._dangling_error("stores", origin, stmt.value)
        else:
            # The local whose memory receives the address now holds it: `h.p = x.Pointer();`.
            holder = self.scopes.current.lookup(self._local_root(target))
            if holder is not None:
                self._local_addresses[id(holder)] = origin

    def _check_return(self, stmt: ReturnStmt) -> None:
        fn = self._current_func
        name = fn.name if fn else "<unknown>"
        expected = fn.resolved_return if fn is not None and fn.resolved_return is not None else U0
        if stmt.value is None:
            if not isinstance(expected, VoidType):
                raise SemanticError(
                    f"function '{name}' must return {expected}",
                    stmt.location,
                    span=self._location_span(stmt.location, len("ret")),
                    hint="return a value or change the function return type to U0",
                )
            return
        actual = self._check_expr(stmt.value)
        if isinstance(expected, VoidType):
            raise SemanticError(
                f"function '{name}' returns U0 and must not return a value",
                getattr(stmt.value, "location", None),
                span=self._expr_span(stmt.value),
                hint="use 'ret;' or change the function return type",
            )
        self._check_conversion(expected, stmt.value, "return", actual=actual)
        self._reject_temporary_address("returns", stmt.value)
        origin = self._local_address(stmt.value)
        if origin is not None:
            raise self._dangling_error("returns", origin, stmt.value)

    def _warn_unused_value(self, expr: Expr, ty: VelaType) -> None:
        """Warn about an expression statement whose value is thrown away.

        A call whose result is not U0 has its return value ignored; an expression with
        no call or increment anywhere inside it does nothing at all.
        """
        if isinstance(expr, (CallExpr, MethodCallExpr)):
            if not isinstance(ty, VoidType):
                self.diagnostics.warn(
                    f"return value of {self._call_display(expr)} is ignored",
                    expr.location,
                    hint="store the result in a variable, or remove the call if it is not needed",
                )
        elif not self._has_side_effect(expr):
            self.diagnostics.warn(
                "statement has no effect",
                expr.location,
                hint="the expression computes a value that is never used",
            )

    def _has_side_effect(self, expr: Expr) -> bool:
        if isinstance(expr, (CallExpr, MethodCallExpr, MultiDispatchExpr)):
            return True
        if isinstance(expr, UnaryExpr) and expr.op in ("post++", "post--"):
            return True
        return any(
            self._has_side_effect(child)
            for child in vars(expr).values()
            if isinstance(child, Expr)
        )

    @staticmethod
    def _call_display(expr: Expr) -> str:
        if isinstance(expr, MethodCallExpr):
            receiver = getattr(expr.obj, "inferred_type", None)
            if isinstance(receiver, (PtrType_, RefType)):
                receiver = receiver.inner
            prefix = f"{receiver}." if isinstance(receiver, (ClassType, TypeDeclType)) else ""
            return f"{prefix}{expr.method}()"
        if isinstance(expr, CallExpr) and expr.callee is not None:
            type_args = f"<{', '.join(type_spelling(t) for t in expr.type_args)}>" if expr.type_args else ""
            return f"{expr.callee.name}{type_args}()"
        return "the call"

    # ------------------------------------------------------------ expressions

    def _check_expr(self, expr: Expr | None) -> VelaType:
        ty = self._check_expr_type(expr)
        expr.inferred_type = ty
        return ty

    def _check_expr_type(self, expr: Expr) -> VelaType:
        if isinstance(expr, IntLiteral):
            if expr.value < 0 or expr.value > 0xFFFF:
                raise SemanticError(
                    f"integer literal {expr.value} is outside the 16-bit range",
                    expr.location,
                    span=self._expr_span(expr),
                    hint="use a value between 0 and 65535",
                )
            return I16 if expr.value <= 0x7FFF else U16
        if isinstance(expr, FloatLiteral):
            return F16
        if isinstance(expr, BoolLiteral):
            return B8
        if isinstance(expr, StringLiteral):
            if expr.value not in self.string_labels:
                self.string_labels[expr.value] = f"__str_{len(self.string_labels) + 1}"
                self.string_literals.append(expr.value)
            return PtrType_(inner=U8)
        if isinstance(expr, CharLiteral):
            if ord(expr.value) > 0xFF:
                raise SemanticError(
                    f"char literal U+{ord(expr.value):04X} is outside the U8 range",
                    expr.location,
                    span=self._expr_span(expr),
                    hint="Char is U8; use a character with codepoint 0..255",
                )
            return U8
        if isinstance(expr, NullLiteral):
            return NULL_PTR
        if isinstance(expr, IdentifierExpr):
            return self._check_identifier(expr)
        if isinstance(expr, BinaryExpr):
            return self._check_binary(expr)
        if isinstance(expr, UnaryExpr):
            return self._check_unary(expr)
        if isinstance(expr, CallExpr):
            return self._check_call(expr)
        if isinstance(expr, MethodCallExpr):
            return self._check_method_call(expr)
        if isinstance(expr, FieldAccessExpr):
            return self._check_field_access(expr)
        if isinstance(expr, IndexExpr):
            return self._check_index(expr)
        if isinstance(expr, DerefExpr):
            return self._check_deref(expr)
        if isinstance(expr, AddressOfExpr):
            return self._check_address_of(expr)
        if isinstance(expr, MultiDispatchExpr):
            return self._check_multi_dispatch(expr)
        raise SemanticError(
            f"unsupported expression node {type(expr).__name__}",
            getattr(expr, "location", None),
            span=self._expr_span(expr),
        )

    def _no_self_error(self, location: SourceLocation | None, span: SourceSpan | None = None) -> SemanticError:
        return SemanticError("'self' is not available in a static method", location, span=span,
                             hint="a static method has no object; use an object's methods and fields through a variable")

    def _check_identifier(self, expr: IdentifierExpr) -> VelaType:
        span = self._expr_span(expr, len(expr.name))
        self._reject_unsupported_receiver_name(expr.name, "receiver", expr.location, span)
        if "::" in expr.name:
            symbol = self._resolve_path(expr.name.split("::"), expr.location, expr.segment_args)
        else:
            symbol = self._lookup_name(expr.name, expr.location)
        if symbol is None:
            raise self._undefined_name_error("identifier", expr.name, expr.location, span,
                                             self.scopes.visible_names())
        if symbol.kind == "noself":
            raise self._no_self_error(expr.location, span)
        if symbol.kind in {"module", "folder"}:
            raise SemanticError(
                f"'{expr.name}' is a {symbol.kind}, not a value",
                expr.location,
                span=span,
                hint=f"reach its elements with a path: {expr.name}::Name",
            )
        if symbol.kind not in {"var", "param"}:
            raise SemanticError(
                f"'{expr.name}' is a {self._symbol_kind_name(symbol)}, not a value",
                expr.location,
                span=span,
                hint="use variables, parameters, fields, or call functions with parentheses",
            )
        if symbol.is_global:
            expr.ref_kind = "global"
            expr.key = symbol.declaration.key
            return self._var_type(symbol.declaration)
        if symbol.class_name is not None:
            if not self._accessible(symbol):
                raise self._private_error(
                    f"field '{expr.name}' of class {self._class_display(symbol.class_name)}", symbol.owner,
                    expr.location, span,
                )
            expr.ref_kind = "field"
        elif symbol.kind == "param":
            expr.ref_kind = "self" if isinstance(symbol.declaration, FunctionDecl) else "param"
        else:
            expr.ref_kind = "local"
        return symbol.type

    def _check_binary(self, expr: BinaryExpr) -> VelaType:
        lt = self._check_expr(expr.left)
        rt = self._check_expr(expr.right)
        if expr.op in ("&&", "||"):
            self._require_b8(expr.left, lt)
            self._require_b8(expr.right, rt)
            return B8
        if expr.op in ("==", "!=", "<", ">", "<=", ">="):
            self._check_comparison_operands(expr.op, lt, rt, expr)
            return B8
        self._check_arithmetic_operands(expr.op, lt, rt, expr)
        result = self._numeric_common_type(lt, rt, expr.left, expr.right)
        if result is None:
            raise SemanticError(
                f"operator '{expr.op}' requires compatible numeric operands, got {lt} and {rt}",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint="use Cast<T>(expr) when signedness conversion is intentional",
            )
        return result

    def _require_b8(self, expr: Expr | None, ty: VelaType) -> None:
        if not isinstance(ty, BoolType):
            raise SemanticError(
                f"condition must be B8, got {ty}",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint="compare the value, as in x != 0",
            )

    def _check_unary(self, expr: UnaryExpr) -> VelaType:
        ot = self._check_expr(expr.operand)
        if expr.op == "!":
            self._require_b8(expr.operand, ot)
            return B8
        if expr.op in ("post++", "post--"):
            if not isinstance(expr.operand, (IdentifierExpr, DerefExpr, FieldAccessExpr, IndexExpr)):
                raise SemanticError(
                    f"operator '{expr.op[-2:]}' requires an assignable target",
                    getattr(expr.operand, "location", None),
                    span=self._expr_span(expr.operand),
                    hint="use increment or decrement on variables, fields, dereferences, or indexed elements",
                )
            if not isinstance(ot, IntType):
                raise SemanticError(
                    f"operator '{expr.op[-2:]}' requires an integer target, got {ot}",
                    getattr(expr.operand, "location", None),
                    span=self._expr_span(expr.operand),
                    hint="increment and decrement are integer-only",
                )
            return ot
        if not ot.is_numeric():
            raise SemanticError(
                f"operator '-' requires a numeric operand, got {ot}",
                getattr(expr.operand, "location", None),
                span=self._expr_span(expr.operand),
                hint="use unary '-' only with integer or F16 values",
            )
        if isinstance(expr.operand, IntLiteral):
            value = -expr.operand.value
            if not self._int_literal_fits(value, I16):
                raise SemanticError(
                    f"integer literal {value} is outside the I16 range",
                    expr.location,
                    span=self._expr_span(expr),
                    hint="use a value between -32768 and 32767",
                )
            return I16
        return ot

    def _check_index(self, expr: IndexExpr) -> VelaType:
        ot = self._check_expr(expr.obj)
        index_ty = self._check_expr(expr.index)
        if not isinstance(ot, PtrType_):
            raise SemanticError(
                f"indexing requires a pointer, got {ot}",
                getattr(expr.obj, "location", None),
                span=self._expr_span(expr.obj),
                hint="index only Ptr<T> values",
            )
        if isinstance(ot.inner, VoidType):
            raise SemanticError(
                "cannot index Ptr<U0>",
                getattr(expr.obj, "location", None),
                span=self._expr_span(expr.obj),
                hint="cast the pointer to Ptr<T> with a concrete element type first",
            )
        if isinstance(ot.inner, TypeDeclType):
            raise SemanticError(
                f"cannot index {ot}: a type has no size",
                getattr(expr.obj, "location", None),
                span=self._expr_span(expr.obj),
                hint="reach the object with p.Method(), or index a Ptr to a class",
            )
        if not isinstance(index_ty, IntType):
            raise SemanticError(
                f"pointer index must be an integer, got {index_ty}",
                getattr(expr.index, "location", None),
                span=self._expr_span(expr.index),
                hint="use an integer element index",
            )
        return self._self_class() if isinstance(ot.inner, SelfType) else ot.inner

    def _check_deref(self, expr: DerefExpr) -> VelaType:
        ot = self._check_expr(expr.operand)
        if not isinstance(ot, PtrType_):
            raise SemanticError(
                f"dereference requires a pointer, got {ot}",
                getattr(expr.operand, "location", None),
                span=self._expr_span(expr.operand),
                hint="use '*' only on Ptr<T> values",
            )
        if isinstance(ot.inner, VoidType):
            raise SemanticError(
                "cannot dereference Ptr<U0>",
                getattr(expr.operand, "location", None),
                span=self._expr_span(expr.operand),
                hint="cast the pointer to Ptr<T> with a concrete element type first",
            )
        if (is_object(ot.inner) and not self._substituted()) or isinstance(ot.inner, SelfType):
            text = self._expr_text(expr.operand) or "p"
            raise SemanticError(
                f"cannot dereference a pointer to an object with *; use {text}.x or {text}[0]",
                expr.location,
                span=self._expr_span(expr),
                hint="'.' reaches the fields and methods of the object a Ptr points to",
            )
        return ot.inner

    def _check_address_of(self, expr: AddressOfExpr) -> VelaType:
        operand = expr.operand
        ot = self._check_expr(operand)
        if is_object(ot) and not self._substituted():
            text = self._expr_text(operand) or "t"
            raise SemanticError(
                f"cannot take the address of an object with &; use {text}.Pointer()",
                expr.location,
                span=self._expr_span(expr),
                hint="Pointer() and Reference() give the address of an object",
            )
        if isinstance(operand, IdentifierExpr):
            if operand.ref_kind in {"local", "param", "self"}:
                raise SemanticError(
                    f"cannot take address of local or parameter '{operand.name}'; "
                    "only globals, fields, dereferences and indexed pointers are addressable",
                    expr.location,
                )
        elif not isinstance(operand, (DerefExpr, FieldAccessExpr, IndexExpr)) or (
                isinstance(operand, FieldAccessExpr) and self._is_temporary_object(self._object_root(operand))):
            raise SemanticError("address-of requires an addressable expression", expr.location)
        return PtrType_(inner=unspelled(ot))

    def _self_class(self) -> ClassType | None:
        return self.class_types.get(self._current_class) if self._current_class else None

    def _member_owner(self, recv: VelaType, obj: Expr | None, what: str,
                      expr: Expr) -> tuple[ClassType | TypeDeclType, VelaType]:
        """The class or `type` whose members ``.`` reaches on ``recv``, and the receiver's static class.

        `.` reaches the members of an object, through a Ptr or Ref too; on a
        bounded type parameter it reaches the members of the bound.
        """
        inner = recv.inner if isinstance(recv, (PtrType_, RefType)) else recv
        if isinstance(inner, SelfType):
            return self._self_class(), SELF
        if isinstance(inner, (ClassType, TypeDeclType)):
            return inner, inner
        if isinstance(inner, TypeParamType):
            if inner.bound is None:
                raise SemanticError(
                    f"{inner} has no members; add a bound such as <{inner} : Shape>",
                    getattr(obj, "location", None),
                    span=self._expr_span(obj),
                    hint="a bound names the class or type whose members the parameter offers",
                )
            return inner.bound, inner
        box = _BOX_CLASS_HINT.get(inner)
        if box is not None:
            hint = None
            if isinstance(expr, MethodCallExpr) and expr.method in {"Pointer", "Reference"} and recv is inner:
                hint = f"take its address with &{self._expr_text(obj) or 'x'}"
            raise SemanticError(
                f"primitive type '{inner}' has no {what}; use {box}",
                getattr(expr, "location", None),
                hint=hint or f"import {box} and store the value in an object of that class",
            )
        subject = "method call" if what == "methods" else "field access"
        raise SemanticError(
            f"{subject} requires a class instance, got {recv}",
            getattr(obj, "location", None),
            span=self._expr_span(obj),
            hint=f"use {what} only on objects, and on Ptr or Ref values of a class",
        )

    def _check_field_access(self, expr: FieldAccessExpr) -> VelaType:
        self._reject_module_member_access(expr.obj, expr.field_name)
        recv = self._check_expr(expr.obj)
        owner, _ = self._member_owner(recv, expr.obj, "fields", expr)
        location = expr.field_location or expr.location
        span = self._location_span(location, len(expr.field_name))
        info = self._find_field(owner, expr.field_name) if isinstance(owner, ClassType) else None
        if info is None:
            static = self._static_member(owner, expr.field_name) if isinstance(owner, ClassType) else None
            if static is not None and static.kind == "var":
                raise SemanticError(
                    f"{expr.field_name} is static; use it as {self._class_display(static.class_name)}::{expr.field_name}",
                    location,
                    span=span,
                    hint="a static field belongs to the class, not to an object",
                )
            candidates = [f.name for f in self._class_fields(owner)] if isinstance(owner, ClassType) else []
            raise self._undefined_name_error("field", expr.field_name, location, span, candidates,
                                             owner=f"type '{owner}'")
        ns = self._namespace_of(info.owner)
        if not self._field_is_public(info.decl) and not self._sees_privates_of(ns):
            raise self._private_error(f"field '{info.name}' of class {self._class_display(info.owner)}", ns, location)
        return info.type

    def _check_method_call(self, expr: MethodCallExpr) -> VelaType:
        self._reject_module_member_access(expr.obj, f"{expr.method}()")
        recv = self._check_expr(expr.obj)
        owner, receiver_class = self._member_owner(recv, expr.obj, "methods", expr)
        location = expr.method_location or expr.location
        method = self._find_method(owner, expr.method)
        if method is None:
            static = self._static_member(owner, expr.method) if isinstance(owner, ClassType) else None
            if static is not None and static.kind == "func":
                raise SemanticError(
                    f"{expr.method} is static; call it as {self._class_display(static.class_name)}::{expr.method}()",
                    location,
                    span=self._location_span(location, len(expr.method)),
                    hint="a static method has no object",
                )
            raise self._undefined_name_error(
                "method", expr.method, location, self._location_span(location, len(expr.method)),
                [m.name for m in self._methods(owner)], owner=f"type '{owner}'",
            )
        self._check_method_access(method, location)
        ret, params = self._signature(method)
        self._check_call_arguments(f"{owner}.{expr.method}", [p.name for p in method.params], params,
                                   expr.args, expr)
        expr.method_key = method.key
        expr.owner_key = owner.name
        return substitute_self(ret, receiver_class)

    def _check_multi_dispatch(self, expr: MultiDispatchExpr) -> VelaType:
        target_types: list[ClassType | TypeDeclType] = []
        for target in expr.targets:
            ty = self._check_expr(target)
            inner = ty.inner if isinstance(ty, (PtrType_, RefType)) else ty
            if isinstance(inner, SelfType):
                inner = self._self_class()
            if not isinstance(inner, (ClassType, TypeDeclType)):
                raise SemanticError(
                    f"multi-dispatch target must be a class instance, got {ty}",
                    getattr(target, "location", None),
                    span=self._expr_span(target),
                    hint="use {a, b}.method(...) only with objects, and Ptr or Ref values of a class",
                )
            self._ensure_ancestry(inner)
            target_types.append(inner)
        owner = self._dispatch_owner(target_types, expr.method)
        if owner is None:
            names = [str(ty) for ty in dict.fromkeys(target_types)]
            listed = " and ".join([", ".join(names[:-1]), names[-1]]) if len(names) > 1 else names[0]
            raise SemanticError(
                f"multi-dispatch targets {listed} have no common ancestor other than "
                f"Storeable with a method '{expr.method}'",
                expr.location,
                span=self._expr_span(expr),
                hint="the targets must share a class or type ancestor that declares or inherits the method",
            )
        method = self._find_method(owner, expr.method)
        self._check_method_access(method, expr.location)
        ret, params = self._signature(method)
        if ret != U0:
            raise SemanticError(
                f"multi-dispatch method '{owner}.{expr.method}' must return U0, got {ret}",
                expr.location,
                span=self._expr_span(expr),
                hint="a multi-dispatch call discards results, so its method shall return U0",
            )
        self._check_call_arguments(f"{owner}.{expr.method}", [p.name for p in method.params], params,
                                   expr.args, expr)
        # Each target owns the object it receives: only a copyable class can give one to each.
        for arg in expr.args:
            ty = params[arg.param_index]
            if isinstance(ty, ClassType) and self.is_destructible(ty):
                raise SemanticError(
                    f"cannot pass a {ty} object to several targets: {ty} is not copyable",
                    getattr(arg.value, "location", None),
                    span=self._expr_span(arg.value),
                    hint=f"pass a Ref<{ty}> or a Ptr<{ty}>, or call each target separately",
                )
        expr.owner_key = owner.name
        return U0

    def _dispatch_owner(self, targets: list[ClassType | TypeDeclType],
                        method: str) -> ClassType | TypeDeclType | None:
        """The nearest ancestor shared by every target, other than Storeable, that has ``method``."""
        shared = set.intersection(*(set(self._ancestors(ty)) for ty in targets[1:])) if len(targets) > 1 else None
        for candidate in self._ancestors(targets[0]):
            if candidate.name == STOREABLE_KEY or (shared is not None and candidate not in shared):
                continue
            if self._find_method(candidate, method) is not None:
                return candidate
        return None

    # ------------------------------------------------------------------ calls

    def _check_call(self, expr: CallExpr) -> VelaType:
        callee = expr.callee
        if not isinstance(callee, IdentifierExpr):
            raise SemanticError(
                "call target must be a function name",
                getattr(callee, "location", None),
                span=self._expr_span(callee) if callee else None,
            )
        span = self._expr_span(callee, len(callee.name))
        self._reject_unsupported_receiver_name(callee.name, "function", callee.location, span)
        if "::" in callee.name:
            symbol = self._resolve_path(callee.name.split("::"), callee.location, callee.segment_args)
        else:
            symbol = self._lookup_name(callee.name, callee.location)
        if symbol is None:
            raise self._undefined_name_error("function", callee.name, callee.location, span,
                                             self.scopes.visible_names(kinds={"func"}))
        if symbol.kind == "noself":
            raise self._no_self_error(callee.location, span)
        if symbol.kind != "func":
            raise SemanticError(
                f"'{callee.name}' is a {self._symbol_kind_name(symbol)}, not a function",
                callee.location,
                span=span,
            )
        fn = symbol.declaration
        callee.key = fn.key
        if fn.key in INTRINSICS and "intrinsic" in fn.tags:
            expr.intrinsic = fn.key
            return self._check_intrinsic(expr)
        if fn.generic_params and fn.key in self._templates:
            return self._check_generic_call(expr, fn)
        if expr.type_args:
            self._check_type_arg_count(callee.name, 0, len(expr.type_args), callee.location)
        ret, params = self._signature(fn)
        self._check_call_arguments(callee.name, [p.name for p in fn.params], params, expr.args, expr)
        return ret

    def _check_generic_call(self, expr: CallExpr, fn: FunctionDecl) -> VelaType:
        """A generic function call: explicit type arguments first, the others inferred from the arguments."""
        name = expr.callee.name
        params = fn.generic_params
        if len(expr.type_args) > len(params):
            self._check_type_arg_count(name, len(params), len(expr.type_args), expr.callee.location)
        explicit = [self._type_argument(texpr) for texpr in expr.type_args]
        self._match_arguments(name, [p.name for p in fn.params], expr.args, expr)
        arg_types = [self._check_expr(arg.value) for arg in expr.args]
        if len(explicit) < len(params):
            identity = self._instances[fn.key]
            _, template_params = self._signature(identity.decl)
            bindings = {param.name: ty for param, ty in zip(params, explicit)}
            literals: list[tuple[VelaType, VelaType]] = []
            for arg, ty in zip(expr.args, arg_types):
                expected = template_params[arg.param_index]
                if self._int_literal_value(arg.value) is not None and isinstance(expected, TypeParamType):
                    literals.append((expected, ty))
                else:
                    self._unify(expected, ty, bindings, fn, arg.value)
            # An integer literal takes the type the other arguments give, else its own.
            for expected, ty in literals:
                if expected.owner == fn.key and expected.name not in bindings:
                    bindings[expected.name] = ty
            missing = [param.name for param in params if param.name not in bindings]
            if missing:
                raise SemanticError(
                    f"cannot infer type argument {missing[0]} of {fn.name}",
                    expr.location,
                    span=self._expr_span(expr),
                    hint=f"write the type arguments, as in {name}<...>(...)",
                )
            args = tuple(bindings[param.name] for param in params)
        else:
            args = tuple(explicit)
        instance = self._instantiate(fn.key, args, expr.location)
        ret, instance_params = self._signature(instance.decl)
        self._check_argument_values(name, instance_params, expr.args, arg_types)
        expr.callee.key = instance.key
        return ret

    def _unify(self, expected: VelaType, actual: VelaType, bindings: dict[str, VelaType],
               fn: FunctionDecl, expr: Expr | None) -> None:
        if isinstance(expected, TypeParamType) and expected.owner == fn.key:
            if isinstance(actual, RefType):
                actual = PtrType_(actual.inner)
            known = bindings.get(expected.name)
            if known is None or known == actual or self._types_compatible(known, actual):
                bindings.setdefault(expected.name, actual)
                return
            if self._types_compatible(actual, known):
                bindings[expected.name] = actual
                return
            raise SemanticError(
                f"cannot infer type argument {expected.name} of {fn.name}: got {known} and {actual}",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint=f"write the type arguments, as in {fn.name}<{known}>(...)",
            )
        if isinstance(expected, (PtrType_, RefType)) and isinstance(actual, (PtrType_, RefType)):
            self._unify(expected.inner, actual.inner, bindings, fn, expr)
        elif (isinstance(expected, ClassType) and isinstance(actual, ClassType)
              and expected.template is not None and expected.template == actual.template):
            for inner_expected, inner_actual in zip(expected.args, actual.args):
                self._unify(inner_expected, inner_actual, bindings, fn, expr)

    def _check_call_arguments(self, display: str, names: list[str], types: list[VelaType],
                              args: list[Argument], node: ASTNode) -> None:
        """One rule for every call: positional, then named, arguments; checked in source order."""
        self._match_arguments(display, names, args, node)
        arg_types = [self._check_expr(arg.value) for arg in args]
        self._check_argument_values(display, types, args, arg_types)

    def _match_arguments(self, display: str, names: list[str], args: list[Argument], node: ASTNode) -> None:
        """Bind each argument to a parameter: ``param_index`` on the argument."""
        bound: set[int] = set()
        named = False
        positional = 0
        for arg in args:
            if arg.name is None:
                if named:
                    raise SemanticError("positional argument after a named argument", arg.location,
                                        span=self._expr_span(arg.value),
                                        hint="write the positional arguments first")
                if positional >= len(names):
                    raise self._arity_error(display, len(names), len(args), node)
                index = positional
                positional += 1
            else:
                named = True
                if arg.name not in names:
                    raise SemanticError(
                        f"{display} has no parameter named '{arg.name}'",
                        arg.location,
                        hint=did_you_mean(arg.name, names)
                        or (f"its parameters are {', '.join(names)}" if names else f"{display} takes no arguments"),
                    )
                index = names.index(arg.name)
            if index in bound:
                raise SemanticError(f"parameter '{names[index]}' of {display} is given more than once",
                                    arg.location, hint="pass each parameter once")
            bound.add(index)
            arg.param_index = index
        missing = [name for index, name in enumerate(names) if index not in bound]
        if missing:
            raise self._arity_error(display, len(names), len(args), node, missing)

    def _arity_error(self, display: str, expected: int, actual: int, node: ASTNode,
                     missing: list[str] | None = None) -> SemanticError:
        noun = "argument" if expected == 1 else "arguments"
        detail = f" (missing {', '.join(repr(name) for name in missing)})" if missing else ""
        return SemanticError(
            f"{display} expects {expected} {noun}, got {actual}{detail}",
            getattr(node, "location", None),
            span=getattr(node, "span", None) or self._location_span(getattr(node, "location", None)),
            hint="adjust the argument list to match the declaration",
        )

    def _check_argument_values(self, display: str, types: list[VelaType], args: list[Argument],
                               arg_types: list[VelaType]) -> None:
        for arg, actual in zip(args, arg_types):
            # A named argument is reported by its name, a positional one by its position.
            label = f"'{arg.name}'" if arg.name else str(arg.param_index + 1)
            self._check_conversion(types[arg.param_index], arg.value, "argument", actual=actual,
                                   argument=label, callee=display)

    # ------------------------------------------------------------- intrinsics

    def _check_intrinsic(self, expr: CallExpr) -> VelaType:
        key = expr.intrinsic
        name = expr.callee.name
        location = expr.callee.location
        if key == SIZEOF_KEY:
            if expr.args:
                spelled = self._expr_text(expr.args[0].value) or "T"
                raise SemanticError(f"SizeOf takes no arguments; write SizeOf<{spelled}>()", expr.location,
                                    span=self._expr_span(expr), hint="the type goes between < and >")
            self._check_type_arg_count(name, 1, len(expr.type_args), location)
            ty = self._type_argument(expr.type_args[0])
            expr.type_values = [ty]
            return I16
        if key == INIT_KEY:
            self._check_type_arg_count(name, 1, len(expr.type_args), location)
            ty = self._resolve_type(expr.type_args[0])
            target = ty.inner if isinstance(ty, PtrType_) else ty
            if isinstance(target, TypeParamType):
                raise SemanticError(f"Init needs a concrete class; '{target}' is a type parameter",
                                    expr.location, span=self._expr_span(expr),
                                    hint="take the object as a parameter, or construct it where the class is known")
            if not isinstance(target, ClassType):
                raise SemanticError(f"Init creates objects of a class; '{ty}' is not a class", expr.location,
                                    span=self._expr_span(expr),
                                    hint="write Init<P>(...) for an object, Init<Ptr<P>>(...) for one on the heap")
            self._ensure_ancestry(target)
            names, params = self._on_alloc_params(target.name)
            self._check_call_arguments(f"Init<{ty}>", names, params, expr.args, expr)
            expr.type_values = [ty]
            return ty
        if key == CAST_KEY:
            if not expr.type_args:
                raise SemanticError("Cast needs a type argument, as in Cast<I16>(x)", expr.location,
                                    span=self._expr_span(expr))
            if len(expr.type_args) > 2:
                self._check_type_arg_count(name, 2, len(expr.type_args), location)
            target = self._resolve_type(expr.type_args[0])
            self._match_arguments(name, ["value"], expr.args, expr)
            value = expr.args[0].value
            source = self._check_expr(value)
            if len(expr.type_args) == 2:
                declared = self._type_argument(expr.type_args[1])
                self._check_argument_values(name, [declared], expr.args, [source])
                source = declared
            self._check_cast(source, target, value, expr)
            expr.type_values = [target, source]
            return target
        if key == FREE_KEY:
            if len(expr.type_args) > 1:
                self._check_type_arg_count(name, 1, len(expr.type_args), location)
            self._match_arguments(name, ["pointer"], expr.args, expr)
            value = expr.args[0].value
            actual = self._check_expr(value)
            if is_object(actual) or isinstance(actual, TypeParamType):
                raise SemanticError(
                    f"Free releases heap memory through a pointer; '{self._expr_text(value) or 'the object'}' "
                    "is destroyed at the end of its scope",
                    getattr(value, "location", None),
                    span=self._expr_span(value),
                    hint="objects in variables need no Free; free what Init<Ptr<T>> or Malloc returned",
                )
            if expr.type_args:
                pointee = self._type_argument(expr.type_args[0], pointee=True)
                self._check_argument_values(name, [PtrType_(pointee)], expr.args, [actual])
            elif isinstance(actual, (PtrType_, RefType)):
                pointee = actual.inner
            else:
                raise SemanticError(
                    f"Free expects a pointer, got {actual}",
                    getattr(value, "location", None),
                    span=self._expr_span(value),
                    hint="only values returned by Malloc, Init<Ptr<T>>, null, or pointer expressions can be freed",
                )
            self._reject_temporary_address("frees", value)
            origin = self._local_address(value)
            if origin is not None:
                raise self._dangling_error("frees", origin, value)
            expr.type_values = [pointee]
            return U0
        if len(expr.type_args) > 1:
            self._check_type_arg_count(name, 1, len(expr.type_args), location)
        self._match_arguments(name, ["value"], expr.args, expr)
        value = expr.args[0].value
        actual = self._check_expr(value)
        if expr.type_args:
            declared = self._type_argument(expr.type_args[0])
            self._check_argument_values(name, [declared], expr.args, [actual])
            actual = declared
        if isinstance(actual, VoidType):
            raise SemanticError("Print expects a value, got U0", getattr(value, "location", None),
                                span=self._expr_span(value), hint="the call returns nothing to print")
        if isinstance(actual, ClassType) and actual.name != STRING_KEY:
            raise SemanticError(
                f"Print cannot print a {actual} object; pass a String, for example from a method that returns one",
                getattr(value, "location", None),
                span=self._expr_span(value),
                hint="Print records primitives, Ptr and Ref values, and the text of a String",
            )
        expr.type_values = [actual]
        return U0

    def _check_cast(self, source: VelaType, target: VelaType, value: Expr, expr: CallExpr) -> None:
        if self._has_type_params(source) or self._has_type_params(target):
            return
        error = None
        hint = "use Cast<T>(expr) between numbers, pointers and references"
        if is_object(source) or is_object(target):
            error, hint = f"cannot cast {source} to {target}", "objects are not converted; cast a Ptr or Ref to the object"
        elif isinstance(source, VoidType) or isinstance(target, VoidType):
            error = f"cannot cast {source} to {target}"
        elif isinstance(target, BoolType) and not isinstance(source, BoolType):
            error, hint = f"cannot cast {source} to B8", f"compare instead: {self._expr_text(value) or 'x'} != 0"
        elif isinstance(source, FloatType) != isinstance(target, FloatType):
            error = f"cannot cast {source} to {target}"
            hint = "integer and pointer conversions to or from F16 are not supported by the CPU backend"
        if error is not None:
            raise SemanticError(error, expr.location, span=self._expr_span(expr), hint=hint)

    # ------------------------------------------------------------ conversions

    def _is_temporary(self, expr: Expr | None) -> bool:
        """A call result: an object that only this expression owns, so it moves."""
        return isinstance(expr, (CallExpr, MethodCallExpr, MultiDispatchExpr))

    def _is_temporary_object(self, expr: Expr | None) -> bool:
        """A call result that is an object by value, gone when its statement ends."""
        return self._is_temporary(expr) and is_object(expr.inferred_type)

    def _substituted(self) -> bool:
        """Whether a concrete instance is being checked: its body passed with opaque type parameters.

        A rule a type argument breaks there is reported only when it is one of
        the instantiation errors (bound, Ref or type argument, Ref<T> of a
        non-object, copy, F16 Cast, ASM binding, Print, depth); other operations
        keep their generic meaning.
        """
        return self._current_instance is not None and not self._current_instance.abstract

    def _check_conversion(self, target: VelaType, expr: Expr, context: str, *,
                          actual: VelaType | None = None, argument: str = "", callee: str = "") -> None:
        """``expr`` initialises, is assigned to, returned as or passed as a ``target`` value.

        Objects are copied only between the same class, and only when copyable;
        a temporary, and `ret` of a local or a by-value parameter, move instead.
        A non-object value becomes an object by autoboxing.
        """
        if actual is None:
            actual = self._check_expr(expr)

        def mismatch(suffix: str = "", hint: str | None = None) -> SemanticError:
            source = self._mismatch_source_name(target, actual)
            return SemanticError(
                self._mismatch_message(context, target, source, argument, callee) + suffix,
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint=hint or self._conversion_hint(target, actual, expr),
            )

        target_object = is_object(target) or isinstance(target, TypeParamType)
        actual_object = is_object(actual) or isinstance(actual, TypeParamType)
        if target_object:
            if actual == target:
                movable = context == "return" and isinstance(expr, IdentifierExpr) and expr.ref_kind in {"local", "param"}
                if not self._is_temporary(expr) and not movable:
                    self._require_copyable(target, expr)
                return
            if isinstance(target, ClassType) and isinstance(actual, ClassType):
                text = self._expr_text(expr)
                use = f"; use {text}.Reference() or {text}.Pointer()" if text else ""
                raise mismatch(f": objects are copied only between the same class{use}",
                               f"a Ref<{target}> or Ptr<{target}> refers to the object without copying it")
            if isinstance(target, ClassType) and not actual_object and self._autoboxes(target, actual, expr):
                return
            raise mismatch()
        if actual_object or not self._argument_compatible(target, actual, expr):
            raise mismatch()

    def _mismatch_message(self, context: str, target: VelaType, source: str, argument: str, callee: str) -> str:
        if context == "init":
            return f"cannot initialise {target} from {source}"
        if context == "assign":
            return f"cannot assign {source} to {target}"
        if context == "return":
            name = self._current_func.name if self._current_func else "<unknown>"
            return f"function '{name}' returns {target}, got {source}"
        return f"argument {argument} of {callee} expects {target}, got {source}"

    def _autoboxes(self, ct: ClassType, actual: VelaType, expr: Expr) -> bool:
        """A value becomes an object of ``ct`` when its effective OnAlloc takes exactly that one value."""
        self._class_header(ct.name)
        _, params = self._on_alloc_params(ct.name)
        return (len(params) == 1 and not is_object(params[0])
                and self._argument_compatible(params[0], actual, expr))

    def _require_copyable(self, ty: VelaType, expr: Expr) -> None:
        if not isinstance(ty, ClassType) or not self.is_destructible(ty):
            return
        instance = self._current_instance
        if instance is not None and not instance.abstract:
            template, _ = self._templates[instance.template]
            for param, arg in zip(template.generic_params, instance.args):
                if arg != ty:
                    continue
                fn = self._current_func
                where = (template.name if isinstance(instance.decl, FunctionDecl) or fn is None
                         else f"{template.name}.{fn.name}")
                use = ", ".join(str(PtrType_(a)) if a == ty else str(a) for a in instance.args)
                raise InstantiationError(
                    f"{instance.display} cannot be instantiated: {where} copies a {param.name} and {ty} "
                    f"is not copyable; use {template.name}<{use}>",
                    instance.site,
                    hint="a Ptr shares the object instead of copying it",
                )
        text = self._expr_text(expr) or "x"
        raise SemanticError(
            f"cannot copy {ty}: {self._not_copyable_reason(ty)}; share it with {text}.Reference() or {text}.Pointer()",
            getattr(expr, "location", None),
            span=self._expr_span(expr),
            hint="a temporary, such as a call result, moves instead of copying",
        )

    def _types_compatible(self, target: VelaType, source: VelaType) -> bool:
        self._ensure_ancestry(source)
        return types_compatible(target, source, self._self_class())

    def _argument_compatible(self, expected: VelaType, actual: VelaType, expr: Expr | None) -> bool:
        literal_value = self._int_literal_value(expr)
        if isinstance(expected, IntType) and isinstance(actual, IntType) and literal_value is not None:
            return self._int_literal_fits(literal_value, expected)
        if self._types_compatible(expected, actual):
            return True
        # The `null` literal itself converts to every pointer.
        return isinstance(expr, NullLiteral) and isinstance(expected, PtrType_)

    @staticmethod
    def _mismatch_source_name(expected: VelaType, actual: VelaType) -> str:
        if str(actual) == str(expected) and actual != expected:
            # Same spelling, different entities: name the full path.
            inner = actual.inner if isinstance(actual, (PtrType_, RefType)) else actual
            if isinstance(inner, (ClassType, TypeDeclType)):
                return f"{actual} ({inner.name})"
        return str(actual)

    def _conversion_hint(self, expected: VelaType, actual: VelaType, expr: Expr | None) -> str:
        if isinstance(expr, NullLiteral):
            return f"null is a pointer value; use Ptr<{expected}> for a value that may be absent"
        if isinstance(expected, PtrType_) and actual == expected.inner and isinstance(actual, ClassType):
            return f"use Init<{expected}>(...) to build the object on the heap, or take its address with .Pointer()"
        if isinstance(expected, ClassType) and isinstance(actual, (PtrType_, RefType)):
            return "an object holds its fields; reach the pointed object's fields with '.', or keep the pointer"
        if isinstance(expected, RefType) and isinstance(actual, PtrType_):
            return f"a Ptr may be null; use p.Reference() or Cast<{expected}>(p)"
        if isinstance(expected, (PtrType_, RefType)) and isinstance(actual, (PtrType_, RefType)):
            return (f"only pointers to {expected.inner} or to its descendants convert implicitly; "
                    f"use Cast<{expected}>(expr) to convert to an ancestor or an unrelated class")
        return "use Cast<T>(expr) only when the conversion is intentional"

    # --------------------------------------------------------- local addresses

    def _local_address(self, expr: Expr | None) -> str | None:
        """The local variable whose memory ``expr`` points into; None if it does not.

        ``expr`` is a Ptr or Ref, or an object that holds one in a field: a local
        marked by an assignment to its fields, a field of such a local, or
        `Init<C>(...)` given such an argument.
        """
        if isinstance(expr, AddressOfExpr):
            return self._local_root(expr.operand)
        if isinstance(expr, IdentifierExpr) and "::" not in expr.name:
            symbol = self.scopes.current.lookup(expr.name)
            return self._local_addresses.get(id(symbol)) if symbol is not None else None
        if isinstance(expr, FieldAccessExpr) and (
                is_object(expr.inferred_type) or isinstance(expr.inferred_type, (PtrType_, RefType))):
            root = self._object_root(expr)
            return self._local_address(root) if isinstance(root, IdentifierExpr) else None
        if isinstance(expr, CallExpr) and expr.intrinsic == INIT_KEY and is_object(expr.inferred_type):
            return next((origin for arg in expr.args if (origin := self._local_address(arg.value))), None)
        if isinstance(expr, BinaryExpr) and expr.op in {"+", "-"}:
            return self._local_address(expr.left) or self._local_address(expr.right)
        if isinstance(expr, MethodCallExpr) and self._returns_self_address(expr):
            receiver = expr.obj.inferred_type
            if isinstance(receiver, (PtrType_, RefType)):
                return self._local_address(expr.obj)
            return self._local_root(expr.obj)
        return None

    def _returns_self_address(self, expr: MethodCallExpr) -> bool:
        owner = self.class_types.get(expr.owner_key) or self.type_types.get(expr.owner_key)
        method = self._find_method(owner, expr.method) if owner is not None else None
        ret = method.resolved_return if method is not None else None
        return isinstance(ret, (PtrType_, RefType)) and contains_self(ret)

    @staticmethod
    def _object_root(place: Expr | None) -> Expr | None:
        """The object that holds the place ``place`` through by-value fields: `a` for `a.b.c`."""
        while isinstance(place, FieldAccessExpr) and is_object(place.obj.inferred_type):
            place = place.obj
        return place

    def _local_root(self, place: Expr | None) -> str | None:
        """The local variable or by-value parameter whose memory the place ``place`` is part of."""
        place = self._object_root(place)
        if isinstance(place, IdentifierExpr):
            local = place.ref_kind in {"local", "param"} and is_object(place.inferred_type)
            return place.name if local else None
        if isinstance(place, FieldAccessExpr):
            return self._local_address(place.obj)
        if isinstance(place, IndexExpr):
            return self._local_address(place.obj)
        if isinstance(place, DerefExpr):
            return self._local_address(place.operand)
        return None

    def _is_local_place(self, target: Expr) -> bool:
        if isinstance(target, IdentifierExpr):
            return target.ref_kind in {"local", "param"}
        return self._local_root(target) is not None

    def _dangling_error(self, verb: str, origin: str, expr: Expr | None) -> SemanticError:
        name = self._current_func.name if self._current_func else "<unknown>"
        return SemanticError(
            f"{verb} the address of local '{origin}', which is destroyed when {name} returns",
            getattr(expr, "location", None),
            span=self._expr_span(expr),
            hint="keep objects that must outlive the call on the heap, as with Init<Ptr<T>>(...)",
        )

    def _temporary_address(self, expr: Expr | None) -> VelaType | None:
        """The class of the temporary whose memory ``expr``, a Ptr or Ref, points into; None if it does not."""
        if isinstance(expr, AddressOfExpr):
            return self._temporary_root(expr.operand)
        if not (isinstance(expr, MethodCallExpr) and self._returns_self_address(expr)):
            return None
        if isinstance(expr.obj.inferred_type, (PtrType_, RefType)):
            return self._temporary_address(expr.obj)
        return self._temporary_root(expr.obj)

    def _temporary_root(self, place: Expr | None) -> VelaType | None:
        """The class of the temporary whose memory the place ``place`` is part of, as `_local_root` finds a local."""
        place = self._object_root(place)
        if self._is_temporary_object(place):
            return place.inferred_type
        if isinstance(place, (FieldAccessExpr, IndexExpr)):
            return self._temporary_address(place.obj)
        if isinstance(place, DerefExpr):
            return self._temporary_address(place.operand)
        return None

    def _reject_temporary_address(self, verb: str, expr: Expr | None) -> None:
        """The address of a temporary is only an argument or a receiver within its statement."""
        temporary = self._temporary_address(expr)
        if temporary is not None:
            raise SemanticError(
                f"{verb} the address of a temporary {temporary}, which is destroyed at the end of the statement",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint=f"bind the object to a local first, or build it on the heap with Init<Ptr<{temporary}>>(...)",
            )

    # -------------------------------------------------------------------- ASM

    def _check_asm_block(self, stmt: AsmBlock) -> None:
        for binding in stmt.bindings:
            if not binding.tags:
                raise SemanticError(
                    "ASM binding must have an 'in' or 'out' direction tag",
                    binding.location,
                    hint="use [[in]] for an input or [[out]] for an output",
                )
            for tag in binding.tags:
                if tag not in {"in", "out"}:
                    raise SemanticError(
                        f"ASM binding tag must be 'in' or 'out', got '{tag}'",
                        binding.location,
                        hint="use [[in]] for an input or [[out]] for an output",
                    )
            if not self._valid_asm_register(binding.register):
                raise SemanticError(
                    f"ASM binding register must be R0..R9, got '{binding.register}'",
                    binding.location,
                    hint="use a concrete general-purpose register such as R0 or R1",
                )
            self._reject_unsupported_receiver_name(binding.variable, "ASM binding variable", binding.location)
            sym = self._lookup_name(binding.variable, binding.location)
            if sym is None or sym.kind not in {"var", "param"}:
                raise self._undefined_name_error(
                    "ASM binding variable",
                    binding.variable,
                    binding.location,
                    self._location_span(binding.location, len(binding.variable)),
                    self.scopes.visible_names(kinds={"var", "param"}),
                )
            ty = self._var_type(sym.declaration) if sym.is_global else sym.type
            if is_object(ty) or isinstance(ty, TypeParamType) and not self._in_abstract_body():
                raise SemanticError(
                    f"cannot bind a {ty} object to register {binding.register}",
                    binding.location,
                    hint="a register holds a value of up to 16 bits: bind a field, or a Ptr to the object",
                )
            binding.key = sym.declaration.key if sym.is_global else None

        # ASM names a Vela function or global like a bare name in this scope;
        # any other name must be a label of another block or a runtime symbol.
        references, _, _ = asm_control_flow(stmt.body)
        self._asm_labels.update(asm_label_names(stmt.body))
        for name in sorted(references):
            sym = self._lookup_name(name, stmt.location)
            if sym is not None and (sym.kind == "func" or sym.kind == "var" and sym.is_global):
                if not self._accessible(sym):
                    raise self._private_error(f"'{self._symbol_path(sym)}'", sym.owner, stmt.location)
                stmt.names[name] = sym.declaration.key
                continue
            callable_names = [
                visible for visible, candidate in self.scopes.current.visible_symbols().items()
                if candidate.kind == "func" or candidate.kind == "var" and candidate.is_global
            ]
            self._asm_operands.append((name, stmt.location, self._asm_operand_error(name, sym, stmt.location),
                                       callable_names))

    def _in_abstract_body(self) -> bool:
        return self._current_instance is not None and self._current_instance.abstract

    def _asm_operand_error(self, name: str, sym: Symbol | None,
                           location: SourceLocation | None) -> SemanticError | None:
        """Why an ASM operand that is not a label cannot name ``sym``; None for an unknown name."""
        if sym is None:
            hidden = self._private_glob_member(name)
            return self._private_error(f"'{hidden.declaration.key}'", hidden.owner, location) if hidden else None
        if sym.kind in {"var", "param"}:
            if sym.class_name is not None:
                if not self._accessible(sym):
                    return self._private_error(
                        f"field '{name}' of class {self._class_display(sym.class_name)}", sym.owner, location,
                    )
                subject = "field"
            else:
                subject = "parameter" if sym.kind == "param" else "local variable"
            return SemanticError(
                f"{subject} '{name}' cannot be named inside ASM; bind it with [[in]] or [[out]]",
                location,
                hint=f"add [[in]] R1 = {name}; to the bindings and use the register in the body",
            )
        return SemanticError(
            f"'{name}' is a {self._symbol_kind_name(sym)}; "
            "ASM operands can name only functions, globals, labels and runtime symbols",
            location,
        )

    def _private_glob_member(self, name: str) -> Symbol | None:
        """A private element ``name`` of a module that a `*` import in scope reaches."""
        scope = self.scopes.current
        while scope is not None:
            for glob in scope.globs if isinstance(scope, ModuleScope) else ():
                member = glob.module.members.get(name) if glob.module is not None else None
                if member is not None and not self._accessible(member):
                    return member
            scope = scope.parent
        return None

    def _check_asm_operands(self) -> None:
        """Every ASM operand name that is not a function or global is a label or a runtime symbol."""
        known = self._asm_labels | set(RUNTIME_NAMES) | set(RUNTIME_DATA)
        for name, location, error, callable_names in self._asm_operands:
            if name in known:
                continue
            if error is not None:
                raise error
            raise SemanticError(
                f"ASM operand '{name}' is neither a label of an ASM block, a runtime symbol, "
                "nor a function or global visible in this module",
                location,
                hint=did_you_mean(name, [*callable_names, *sorted(known)])
                or "import the function or global into this module, or bind a value with [[in]] or [[out]]",
            )

    @staticmethod
    def _valid_asm_register(register: str) -> bool:
        if not register.startswith("R") or not register[1:].isdigit():
            return False
        return 0 <= int(register[1:]) <= 9

    def _reject_module_member_access(self, obj: Expr | None, member: str) -> None:
        """`geo.Area()`: '.' reaches into objects only; modules use '::'."""
        if not isinstance(obj, IdentifierExpr) or "::" in obj.name:
            return
        sym = self._lookup_name(obj.name, obj.location)
        if sym is not None and sym.kind in {"module", "folder"}:
            raise SemanticError(
                f"'{obj.name}' is a {sym.kind}, not an object; '.' reaches fields and methods of objects",
                obj.location,
                span=self._expr_span(obj, len(obj.name)),
                hint=f"use {obj.name}::{member}",
            )

    # -------------------------------------------------------------- operators

    def _check_arithmetic_operands(self, op: str, left: VelaType, right: VelaType, expr: BinaryExpr) -> None:
        if not left.is_numeric() or not right.is_numeric():
            raise SemanticError(
                f"operator '{op}' requires numeric operands, got {left} and {right}",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint="use arithmetic only with integer or F16 values",
            )
        if op == "%" and (left.is_float() or right.is_float()):
            raise SemanticError(
                "operator '%' requires integer operands",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint="use '/' for F16 division; modulo is integer-only",
            )

    def _check_comparison_operands(self, op: str, left: VelaType, right: VelaType, expr: BinaryExpr) -> None:
        def incompatible(hint: str) -> SemanticError:
            return SemanticError(
                f"operator '{op}' requires compatible operands, got {left} and {right}",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint=hint,
            )

        if op in ("<", ">", "<=", ">="):
            if left.is_numeric() and right.is_numeric():
                if self._numeric_common_type(left, right, expr.left, expr.right) is None:
                    raise SemanticError(
                        f"operator '{op}' requires compatible numeric operands, got {left} and {right}",
                        getattr(expr, "location", None),
                        span=self._expr_span(expr),
                        hint="use Cast<T>(expr) when signedness conversion is intentional",
                    )
                return
            raise SemanticError(
                f"operator '{op}' requires numeric operands, got {left} and {right}",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint="ordered comparisons are only defined for integer and F16 values",
            )
        # `==` between values of a type parameter compares the bytes of the objects it stands for.
        same_objects = left == right and self._substituted()
        for side in (left, right):
            if is_object(side) and not same_objects:
                raise SemanticError(
                    f"cannot compare {side} objects with ==; use Equals, or a.Pointer() == b.Pointer() for identity",
                    getattr(expr, "location", None),
                    span=self._expr_span(expr),
                    hint="== compares primitive values, and the addresses of Ptr and Ref values",
                )
        if isinstance(left, TypeParamType) or isinstance(right, TypeParamType):
            if left == right:
                return
            raise incompatible("values of a type parameter compare only with values of the same parameter")
        if isinstance(left, BoolType) or isinstance(right, BoolType):
            if left == right:
                return
            raise incompatible("B8 values only compare with B8 values")
        if left.is_numeric() and right.is_numeric():
            if self._numeric_common_type(left, right, expr.left, expr.right) is None:
                raise incompatible("use Cast<T>(expr) when signedness conversion is intentional")
            return
        if self._argument_compatible(left, right, expr.right) or self._argument_compatible(right, left, expr.left):
            return
        raise incompatible("compare values of compatible types or use Cast<T>(expr) intentionally")

    def _numeric_common_type(self, left: VelaType, right: VelaType,
                             left_expr: Expr | None, right_expr: Expr | None) -> VelaType | None:
        if isinstance(left, FloatType) and isinstance(right, FloatType):
            return F16
        if isinstance(left, FloatType) or isinstance(right, FloatType):
            return None
        if isinstance(left, IntType) and isinstance(right, IntType):
            if self._argument_compatible(left, right, right_expr):
                return left
            if self._argument_compatible(right, left, left_expr):
                return right
        return None

    # ---------------------------------------------------------------- helpers

    def _expr_span(self, expr: Expr | None, width: int = 1) -> SourceSpan | None:
        if getattr(expr, "span", None) is not None:
            return expr.span
        return self._location_span(getattr(expr, "location", None), width)

    @staticmethod
    def _location_span(location: SourceLocation | None, width: int = 1) -> SourceSpan | None:
        if location is None:
            return None
        return SourceSpan.from_location(location, width)

    def _expr_text(self, expr: Expr | None) -> str | None:
        """Source spelling of a simple expression (a name, field or element), for messages."""
        if isinstance(expr, IdentifierExpr):
            return expr.name
        if isinstance(expr, IntLiteral):
            return str(expr.value)
        if isinstance(expr, FieldAccessExpr):
            base = self._expr_text(expr.obj)
            return f"{base}.{expr.field_name}" if base else None
        if isinstance(expr, IndexExpr):
            base, index = self._expr_text(expr.obj), self._expr_text(expr.index)
            return f"{base}[{index}]" if base and index else None
        return None

    def _undefined_name_error(
        self,
        kind: str,
        name: str,
        location: SourceLocation | None,
        span: SourceSpan | None,
        candidates,
        *,
        owner: str | None = None,
    ) -> SemanticError:
        subject = f"{kind} '{name}'"
        message = f"{owner} has no {subject}" if owner else f"undefined {subject}"
        hint = None if owner else self._stdlib_import_hint(name)
        hint = hint or did_you_mean(name, candidates) or "check the spelling, declaration order, and imports"
        return SemanticError(message, location, span=span, hint=hint)

    def _int_literal_value(self, expr: Expr | None) -> int | None:
        if isinstance(expr, IntLiteral):
            return expr.value
        if isinstance(expr, CharLiteral):
            return ord(expr.value)
        if isinstance(expr, UnaryExpr) and expr.op == "-" and isinstance(expr.operand, IntLiteral):
            return -expr.operand.value
        return None

    def _float_literal_value(self, expr: Expr | None) -> float | None:
        if isinstance(expr, FloatLiteral):
            return expr.value
        if isinstance(expr, UnaryExpr) and expr.op == "-" and isinstance(expr.operand, FloatLiteral):
            return -expr.operand.value
        return None

    @staticmethod
    def _int_literal_fits(value: int, target: IntType) -> bool:
        if target.signed:
            low = -(1 << (target.bits - 1))
            high = (1 << (target.bits - 1)) - 1
        else:
            low = 0
            high = (1 << target.bits) - 1
        return low <= value <= high
