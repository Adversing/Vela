from __future__ import annotations

from dataclasses import replace
from pathlib import Path

from src.errors import DiagnosticCollector, SemanticError, VelaError, SourceLocation, SourceSpan, did_you_mean
from src.parser.ast_nodes import *
from src.semantic.types import (
    VelaType, VoidType, IntType, FloatType, PtrType_,
    ClassType, TypeDeclType, U0, U8, I8, U16, I16, F16, NULL_PTR,
    PRIMITIVE_MAP, types_compatible, is_bool_like, is_object_reference,
)
from src.semantic.scope import ScopeStack, Symbol
from src.semantic.namespaces import (
    AMBIGUOUS, CHECKED, DECLARED, HEADERS, IMPORTED, LAYOUT, SIGNATURES,
    Folder, Group, ModuleScope, Namespace, PreludeScope,
)
from src.semantic.inheritance import InheritanceResolver, VtableInfo
from src.semantic.tag_processor import process_tags
from src.codegen.cpu_target import (
    RUNTIME_DATA, RUNTIME_NAMES, asm_control_flow, asm_label_names,
)

_PRIMITIVE_TO_BOXED: dict[VelaType, str] = {
    I16:  "Int",
    U16:  "Int",
    I8:   "Int",
    U8:   "Char",
    F16:  "Float",
}

BOOL_MODULE = ("stdlib", "types", "bool")
STOREABLE_MODULE = ("stdlib", "core", "storeable")
BOOL_KEY = "stdlib::types::bool::Bool"
STOREABLE_KEY = "stdlib::core::storeable::Storeable"

# Names usable in every module without import, and the stdlib module declaring each.
_PRELUDE: dict[str, tuple[str, ...]] = {
    "true": BOOL_MODULE,
    "false": BOOL_MODULE,
    "Bool": BOOL_MODULE,
    "Int": ("stdlib", "types", "int"),
    "Char": ("stdlib", "types", "char"),
    "Float": ("stdlib", "types", "float"),
    "String": ("stdlib", "types", "string"),
    "Array": ("stdlib", "types", "array"),
    "Matrix": ("stdlib", "types", "matrix"),
    "NULL": ("stdlib", "types", "null"),
    "Storeable": STOREABLE_MODULE,
}

_MEMBER_KINDS = (AliasDecl, ClassDecl, TypeDecl, FunctionDecl, VarDecl, ModuleDecl)

_IMPLICIT_RECEIVER_NAME = "self"
_UNSUPPORTED_RECEIVER_NAME = "this"


# Tags each declaration position accepts (`ASM(...)` bindings are checked apart).
_TAGS_BY_POSITION: dict[str, frozenset[str]] = {
    "field": frozenset({"get", "set", "visible"}),
    "global": frozenset({"static", "visible"}),
    "function": frozenset({"visible"}),
    "method": frozenset({"visible"}),
    "class": frozenset({"visible"}),
    "type": frozenset({"visible"}),
    "alias": frozenset({"visible"}),
    "nested module": frozenset({"visible"}),
    "OnAlloc": frozenset(),
    "OnFree": frozenset(),
    "skeleton method": frozenset(),
    "top-level module": frozenset(),
}
_KNOWN_TAGS = frozenset({"get", "set", "visible", "static", "in", "out"})


class TypeChecker:
    """Single-pass type checker and name resolver."""

    def __init__(self, module_resolver=None, diagnostics: DiagnosticCollector | None = None) -> None:
        self.diagnostics = diagnostics if diagnostics is not None else DiagnosticCollector()
        self.scopes = ScopeStack()
        self.inheritance = InheritanceResolver()
        # Resolved aliases by full path; pending ones by declaration id.
        self.aliases: dict[str, VelaType] = {}
        self._pending_aliases: dict[int, tuple[AliasDecl, Namespace, Symbol]] = {}
        # Aliases being resolved, in resolution order.
        self._active_aliases: dict[int, tuple[AliasDecl, Namespace]] = {}
        # Every table below is keyed by full path identity (see Namespace.key).
        self.class_types: dict[str, ClassType] = {}
        self.vtables: dict[str, VtableInfo] = {}
        self.globals: list[tuple[str, VelaType, Any]] = []
        self.static_objects: dict[str, VarDecl] = {}
        self.boolean_declarations: dict[str, VarDecl] = {}
        self.functions: list[FunctionDecl] = []
        self.class_decls: dict[str, ClassDecl] = {}
        self.type_decls: dict[str, TypeDecl] = {}
        self.string_literals: list[str] = []
        self.string_labels: dict[str, str] = {}
        self._current_func: FunctionDecl | None = None
        self._current_class: str | None = None
        self._current_ns: Namespace | None = None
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
        self._prelude = PreludeScope(frozenset(_PRELUDE), self._prelude_symbol)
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
        self._advance(CHECKED)
        self._check_asm_operands()
        # A module loads after the module that names it: initialize the static
        # objects of later-loaded modules first, each module's in declaration order.
        load_order = {id(group): index for index, group in enumerate(self._groups)}
        self.static_objects = dict(sorted(
            self.static_objects.items(),
            key=lambda item: -load_order[id(self._namespace_of(item[0]).group)],
        ))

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
        where = f"{position} '{name}'" if position not in {"OnAlloc", "OnFree"} else f"{position} of class '{name}'"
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

    def _declare_member(self, ns: Namespace, node: ASTNode) -> Symbol:
        path = f"{ns.key}::{node.name}"
        if isinstance(node, ModuleDecl):
            return self._declare_namespace(node, path, ns, ns.group).symbol
        if isinstance(node, ClassDecl):
            self._check_tags(node.tags, "class", node.name, node.location)
            for fld in node.fields:
                self._check_tags(fld.tags, "field", fld.name, fld.location)
            for method in node.methods:
                self._check_tags(method.tags, "method", method.name, method.location)
            for hook, position in ((node.on_alloc, "OnAlloc"), (node.on_free, "OnFree")):
                if hook is not None:
                    self._check_tags(hook.tags, position, node.name, hook.location)
            node.key = path
            self._key_class_functions(node)
            self.class_decls[path] = node
            # The class's only type object; layout and ancestors complete it later.
            ct = ClassType(name=path, display=node.name, is_boolean=path == BOOL_KEY)
            self.class_types[path] = ct
            return Symbol(name=node.name, type=ct, kind="class", declaration=node)
        if isinstance(node, TypeDecl):
            self._check_tags(node.tags, "type", node.name, node.location)
            for method in node.methods:
                self._check_tags(method.tags, "skeleton method", method.name, method.location)
            node.key = path
            for method in node.methods:
                method.key = f"{path}.{method.name}"
            self.type_decls[path] = node
            ty = TypeDeclType(name=path, methods=tuple(m.name for m in node.methods), display=node.name)
            return Symbol(name=node.name, type=ty, kind="type", declaration=node)
        if isinstance(node, AliasDecl):
            self._check_tags(node.tags, "alias", node.name, node.location)
            symbol = Symbol(name=node.name, type=U0, kind="alias", declaration=node)
            self._pending_aliases[id(node)] = (node, ns, symbol)
            return symbol
        if isinstance(node, FunctionDecl):
            self._check_tags(node.tags, "function", node.name, node.location)
            is_entry = node.name == "main" and ns.parent is None and ns.group is self._entry_group
            node.key = "main" if is_entry else path
            return Symbol(name=node.name, type=U0, kind="func", declaration=node)
        self._check_tags(node.tags, "global", node.name, node.location)
        node.key = path
        return Symbol(name=node.name, type=U0, kind="var", is_global=True,
                      is_static="static" in node.tags, declaration=node)

    @staticmethod
    def _key_class_functions(cls: ClassDecl) -> None:
        for method in cls.methods:
            method.key = f"{cls.key}.{method.name}"
        for hook, label in ((cls.on_alloc, "OnAlloc"), (cls.on_free, "OnFree")):
            if hook is not None:
                hook.key = f"{cls.key}.{label}"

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

    def _prelude_symbol(self, name: str) -> Symbol | None:
        try:
            ns = self._load_file_module(_PRELUDE[name])
        except SemanticError:
            raise
        except VelaError as exc:
            raise SemanticError(
                f"prelude names such as '{name}' require {'::'.join(_PRELUDE[name])} source definitions",
                None,
                hint=exc.message,
            ) from exc
        member = ns.members.get(name)
        if member is not None and not member.visible:
            raise self._private_error(f"prelude name '{name}'", ns, None)
        return member

    def _require(self, group: Group, phase: int) -> None:
        """Bring ``group`` to ``phase`` before its declarations are used from outside it."""
        if group.phase < phase:
            self._advance(phase)

    def _advance(self, upto: int) -> None:
        """Bring every loaded group to ``upto``, the lowest phase first.

        Groups move through each phase together, so imports may form any cycle:
        a phase needs from other groups only what an earlier phase completed.
        Looking up a name, checking its visibility and binding an import need
        the declarations; a class layout needs its parents' layouts, laid out in
        the same batch; a body needs the signatures it calls. Only cycles
        between declarations (aliases, class or `type` parents) are errors.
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
            SIGNATURES: self._signature_phase,
            CHECKED: self._body_phase,
        }
        saved = (self.scopes.current, self._current_ns, self._current_func, self._current_class)
        self._running.extend(batch)
        self._phase_stack.append(phase)
        try:
            if phase == LAYOUT:
                self._layout_groups(batch)
            else:
                for group in batch:
                    for ns in list(group.namespaces):
                        self._enter_namespace(ns)
                        phases[phase](ns)
            for group in batch:
                group.phase = phase
        finally:
            self._phase_stack.pop()
            del self._running[-len(batch):]
            self.scopes.enter(saved[0])
            self._current_ns, self._current_func, self._current_class = saved[1:]

    def _enter_namespace(self, ns: Namespace) -> None:
        self.scopes.enter(ns.scope)
        self._current_ns = ns
        self._current_func = None
        self._current_class = None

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

    def _resolve_path(self, segments: list[str], location: SourceLocation | None) -> Symbol:
        symbol = self._first_segment(segments[0], location)
        for index in range(1, len(segments)):
            symbol = self._path_member(symbol, segments[index], "::".join(segments[:index]), location)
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
        raise SemanticError(
            f"'{prefix}' is a {self._symbol_kind_name(symbol)}, not a module; "
            "'::' reaches only into modules and folders",
            location,
            hint="classes are not namespaces: use '.' on an object for its fields and methods",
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
        """The module declaring the class, `type` or function with full path ``key``."""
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

    def _field_declaration(self, class_key: str, name: str) -> tuple[ClassDecl, VarDecl] | None:
        cls = self.class_decls.get(class_key)
        while cls is not None:
            for fld in cls.fields:
                if fld.name == name:
                    return cls, fld
            parent = self.class_parent(cls)
            cls = self.class_decls.get(parent) if parent else None
        return None

    def _method_is_public(self, method: FunctionDecl) -> bool:
        """`[[visible]]`, a skeleton of a visible `type`, or the implementation of a public inherited method."""
        owner_key = method.key.rsplit(".", 1)[0]
        if owner_key in self.type_decls:
            return "visible" in self.type_decls[owner_key].tags
        if "visible" in method.tags:
            return True
        for ancestor in self._ancestors(self.class_types[owner_key])[1:]:
            declaration = self.class_decls.get(ancestor.name) or self.type_decls[ancestor.name]
            inherited = next((m for m in declaration.methods if m.name == method.name), None)
            if inherited is not None:
                return self._method_is_public(inherited)
        return False

    def _check_method_access(self, method: FunctionDecl, location: SourceLocation | None) -> None:
        owner_key = method.key.rsplit(".", 1)[0]
        ns = self._namespace_of(owner_key)
        if not self._method_is_public(method) and not self._sees_privates_of(ns):
            owner = self.class_types.get(owner_key) or self.type_decls[owner_key].name
            kind = "class" if owner_key in self.class_types else "type"
            raise self._private_error(f"method '{method.name}' of {kind} {owner}", ns, location)

    @staticmethod
    def _symbol_kind_name(symbol: Symbol) -> str:
        return {"func": "function", "var": "variable", "param": "parameter"}.get(symbol.kind, symbol.kind)

    # ---------------------------------------------------------------- phases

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

    def _bind_glob(self, ns: Namespace, target: Symbol, item: ImportItem) -> None:
        spelled = "::".join(item.path)
        if target.kind == "module":
            ns.scope.globs.append({
                name: symbol for name, symbol in target.declaration.members.items() if self._accessible(symbol)
            })
            ns.scope.glob_modules.append(target.declaration)
        elif target.kind == "folder":
            names = self._resolver().folder_modules(list(target.declaration.segments))
            ns.scope.globs.append({
                name: self._path_member(target, name, spelled, item.location) for name in names
            })
        else:
            raise SemanticError(
                f"cannot import '{spelled}::*': '{spelled}' is a {self._symbol_kind_name(target)}",
                item.location,
                hint="'*' imports the elements of a module or the modules of a folder",
            )

    def _bind_import(self, ns: Namespace, name: str, target: Symbol, item: ImportItem) -> None:
        existing = ns.scope.lookup_local(name)
        if existing is None:
            ns.scope.bind(name, target)
            return
        if existing is target:
            return
        if ns.members.get(name) is existing:
            raise SemanticError(
                f"import of '{name}' conflicts with the {self._symbol_kind_name(existing)} "
                f"'{name}' declared in module '{ns.decl.name}'",
                item.location,
                hint="rename the declaration, or refer to the imported element by its path",
            )
        raise SemanticError(
            f"'{name}' is imported more than once",
            item.location,
            hint="import each name once; refer to the other one by its path",
        )

    def _header_phase(self, ns: Namespace) -> None:
        for node in ns.decl.body:
            if isinstance(node, ClassDecl):
                # Storeable is the root of every class: lay it out with them.
                self._load_file_module(STOREABLE_MODULE)
                process_tags(node)
                self._key_class_functions(node)  # tags may have added accessors
                if node.parent is not None:
                    parent = self._lookup_name(node.parent, node.location)
                    if parent is None or parent.kind not in {"class", "type"}:
                        raise SemanticError(
                            f"class '{node.name}' extends unknown class or type '{node.parent}'",
                            node.location,
                        )
                    node.parent_key = parent.type.name
                    if parent.kind == "type":
                        ns.members[node.name].type.complete(interface=parent.type)
                    if node.parent_key == STOREABLE_KEY:
                        raise SemanticError(
                            f"class '{node.name}' must not explicitly extend Storeable; "
                            f"all classes inherit Storeable implicitly",
                            node.location,
                        )
                seen_fields: set[str] = set()
                for fld in node.fields:
                    if "static" in fld.tags:
                        raise SemanticError("[[static]] objects are only supported at module scope", fld.location)
                    if fld.name == _IMPLICIT_RECEIVER_NAME:
                        raise SemanticError(
                            f"class '{node.name}': field name 'self' is reserved for the current object",
                            fld.location,
                            hint="use a distinct field name; 'self' is the implicit receiver inside class methods",
                        )
                    self._reject_unsupported_receiver_name(
                        fld.name,
                        f"class '{node.name}': field",
                        fld.location,
                    )
                    if fld.name in seen_fields:
                        raise SemanticError(
                            f"class '{node.name}': duplicate field '{fld.name}'",
                            fld.location,
                        )
                    seen_fields.add(fld.name)
                self._check_duplicate_methods(f"class '{node.name}'", node.methods)
            elif isinstance(node, TypeDecl):
                self._check_duplicate_methods(f"type '{node.name}'", node.methods)
                if node.parent is not None:
                    parent = self._lookup_name(node.parent, node.location)
                    if parent is None or parent.kind != "type":
                        raise SemanticError(
                            f"type '{node.name}' extends unknown type '{node.parent}'",
                            node.location,
                        )
                    node.parent_key = parent.type.name
                    ns.members[node.name].type.complete(parent=parent.type)

    def _check_duplicate_methods(self, owner: str, methods: list[FunctionDecl]) -> None:
        seen_methods: set[str] = set()
        for method in methods:
            self._reject_unsupported_receiver_name(method.name, f"{owner}: method", method.location)
            if method.name in seen_methods:
                raise SemanticError(
                    f"{owner}: duplicate method '{method.name}'",
                    method.location,
                )
            seen_methods.add(method.name)

    def _layout_groups(self, batch: list[Group]) -> None:
        """Register the batch's classes and types and compute every class layout.

        Every parent of these classes was found by the header phase, so it is
        laid out already or belongs to this batch.
        """
        namespaces = [ns for group in batch for ns in group.namespaces]
        classes = [(ns, node) for ns in namespaces for node in ns.decl.body if isinstance(node, ClassDecl)]
        types = [node for ns in namespaces for node in ns.decl.body if isinstance(node, TypeDecl)]
        if classes:
            self._ensure_root()
        # Field types resolve in their own module (this may load other modules)
        # before the group's classes join the inheritance graph.
        for ns, cls in classes:
            self._enter_namespace(ns)
            for fld in cls.fields:
                self._check_value_storage_type(
                    self._resolve_type(fld.type_expr),
                    f"field '{fld.name}'",
                    fld.location,
                )
        for td in types:
            self.inheritance.register_type(td)
        for _, cls in classes:
            self.inheritance.register_class(cls)
        self.vtables = self.inheritance.resolve_all(self._type_size)
        self._check_inherited_field_conflicts([cls for _, cls in classes])
        for _, cls in classes:
            vt = self.vtables.get(cls.key)
            parent = self.class_parent(cls)
            self.class_types[cls.key].complete(
                parent=self.class_types[parent] if parent else None,
                fields=self._collect_class_fields(cls.key),
                methods=tuple(m.name for m in cls.methods),
                vtable_index=({e.method_name: e.slot_index for e in vt.entries} if vt else {}),
                total_size=vt.class_size if vt else 2,
            )

    def _ensure_root(self) -> None:
        """Storeable, loaded by the header phase, is the root of every class."""
        ns = self._load_file_module(STOREABLE_MODULE)
        if STOREABLE_KEY not in self.class_decls:
            raise SemanticError("stdlib/core/storeable.vl must declare class Storeable", ns.decl.location)
        self.inheritance.root = STOREABLE_KEY

    def _signature_phase(self, ns: Namespace) -> None:
        mod = ns.decl
        for node in mod.body:
            if isinstance(node, AliasDecl) and id(node) in self._pending_aliases:
                self._resolve_alias(node)
        # Resolve every callable signature in its declaration's module, even
        # when a method is called before its body is visited or inherited by
        # a consumer that cannot name its private dependency types.
        for node in mod.body:
            signatures = []
            if isinstance(node, FunctionDecl):
                signatures = [node]
            elif isinstance(node, (ClassDecl, TypeDecl)):
                signatures = list(node.methods)
                if isinstance(node, ClassDecl):
                    signatures.extend(fn for fn in (node.on_alloc, node.on_free) if fn)
            for signature in signatures:
                self._resolve_type(signature.return_type)
                self._check_signature_value_types(signature)
        for node in mod.body:
            if isinstance(node, VarDecl):
                ty = self._resolve_type(node.type_expr)
                self._check_value_storage_type(ty, f"global variable '{node.name}'", node.location)
                ns.members[node.name].type = ty
                if "static" in node.tags:
                    self._validate_static_object(node, ty)
                    self.static_objects[node.key] = node
        if ns.key == "::".join(BOOL_MODULE):
            self._validate_boolean_declarations(ns)
        for node in mod.body:
            if isinstance(node, FunctionDecl):
                ret = self._resolve_type(node.return_type)
                symbol = ns.members[node.name]
                symbol.type = ret
                symbol.return_type = ret
                symbol.params = [self._resolve_type(p.type_expr) for p in node.params]
                self.functions.append(node)

    def _body_phase(self, ns: Namespace) -> None:
        for node in ns.decl.body:
            if isinstance(node, FunctionDecl):
                self._check_function(node)
            elif isinstance(node, ClassDecl):
                self._check_class(node)
            elif isinstance(node, VarDecl):
                ty = self._resolve_type(node.type_expr)
                if node.initializer:
                    init_val = self._check_expr(node.initializer)
                    self._check_initializer_compatible(ty, init_val, node.initializer)
                    if "static" in node.tags:
                        for _, value in node.initializer.kwargs:
                            if isinstance(value, IdentifierExpr) and not getattr(value, "is_static_object", False):
                                raise SemanticError(f"static object '{node.name}' requires static literal or static-object arguments", value.location)
                    if "static" not in node.tags:
                        self._check_global_initializer_static(node.name, ty, node.initializer)
                self.globals.append((node.key, ty, node.initializer))

    # ------------------------------------------------------------- classes

    def is_subtype(self, class_name: str, ancestor: str) -> bool:
        """Whether class ``class_name`` is ``ancestor`` or derives from it (class or type)."""
        cls = self.class_decls.get(class_name)
        while cls is not None:
            if cls.key == ancestor:
                return True
            type_key = cls.parent_key if cls.parent_key in self.type_decls else None
            while type_key is not None:
                if type_key == ancestor:
                    return True
                type_key = self.type_decls[type_key].parent_key
            parent = self.class_parent(cls)
            cls = self.class_decls.get(parent) if parent else None
        return False

    def class_parent(self, cls: ClassDecl) -> str | None:
        """The parent class: the declared one, else the Storeable root (also under a `type` parent)."""
        if cls.parent_key in self.class_decls:
            return cls.parent_key
        if cls.key == self.inheritance.root:
            return None
        return self.inheritance.root

    def _boolean_type(self, location: SourceLocation | None = None) -> VelaType:
        """The canonical stdlib Bool, loaded on first use."""
        try:
            ns = self._load_file_module(BOOL_MODULE)
        except SemanticError:
            raise
        except VelaError as exc:
            raise SemanticError("boolean expressions require stdlib::types::bool source definitions",
                                location, hint=exc.message) from exc
        self._require(ns.group, SIGNATURES)
        ct = self.class_types.get(BOOL_KEY)
        if ct is None or not ct.is_boolean or set(self.boolean_declarations) != {"true", "false"}:
            raise SemanticError("stdlib::types::bool must define class Bool and static true/false objects")
        return self._class_reference(ct, "Bool")

    def _validate_static_object(self, node: VarDecl, ty: VelaType) -> None:
        init = node.initializer
        if not (isinstance(ty, PtrType_) and isinstance(ty.inner, ClassType)
                and isinstance(init, InitExpr)
                and getattr(self._lookup_name(init.class_name, init.location), "type", None) == ty.inner):
            raise SemanticError(f"static object '{node.name}' requires a concrete class Init initializer", node.location)
        if any(not isinstance(value, (IntLiteral, FloatLiteral, CharLiteral, StringLiteral, NullLiteral, IdentifierExpr))
               and not (isinstance(value, UnaryExpr) and value.op == "-"
                        and isinstance(value.operand, (IntLiteral, FloatLiteral)))
               for _, value in init.kwargs):
            raise SemanticError(f"static object '{node.name}' requires static literal or static-object arguments", node.location)

    def _validate_boolean_declarations(self, ns: Namespace) -> None:
        ct = self.class_types.get(BOOL_KEY)
        if ct is None or ("value", I8) not in ct.fields:
            raise SemanticError("stdlib::types::bool requires class Bool with an I8 value field", ns.decl.location)
        for name in ("true", "false"):
            sym = ns.members.get(name)
            if not (sym and sym.is_static and isinstance(sym.declaration, VarDecl)
                    and isinstance(sym.type, PtrType_) and isinstance(sym.type.inner, ClassType)
                    and sym.type.inner.is_boolean):
                raise SemanticError(f"stdlib::types::bool must declare [[static]] Bool {name} = Init<Bool>(...)", ns.decl.location)
            self.boolean_declarations[name] = sym.declaration

    def _check_duplicate_top_level_declarations(self, mod: ModuleDecl) -> None:
        seen: dict[str, str] = {}
        for node in mod.body:
            if not isinstance(node, _MEMBER_KINDS):
                continue
            name = node.name
            kind = self._decl_kind(node)
            self._reject_unsupported_receiver_name(
                name,
                f"top-level {kind}",
                getattr(node, "location", None),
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

    def _decl_kind(self, node: ASTNode) -> str:
        if isinstance(node, AliasDecl):
            return "alias"
        if isinstance(node, ClassDecl):
            return "class"
        if isinstance(node, TypeDecl):
            return "type"
        if isinstance(node, FunctionDecl):
            return "function"
        if isinstance(node, VarDecl):
            return "variable"
        if isinstance(node, ModuleDecl):
            return "module"
        return "declaration"

    def _collect_class_fields(self, class_name: str) -> tuple[tuple[str, VelaType], ...]:
        cls = self.class_decls.get(class_name)
        if cls is None:
            return ()
        fields: list[tuple[str, VelaType]] = []
        if cls.parent_key in self.class_decls:
            fields.extend(self._collect_class_fields(cls.parent_key))
        fields.extend((f.name, self._resolve_type(f.type_expr)) for f in cls.fields)
        return tuple(fields)

    def _check_inherited_field_conflicts(self, classes: list[ClassDecl]) -> None:
        for cls in classes:
            if cls.parent_key not in self.class_decls:
                continue
            inherited = {name for name, _ in self._collect_class_fields(cls.parent_key)}
            for field in cls.fields:
                if field.name in inherited:
                    raise SemanticError(
                        f"class '{cls.name}': field '{field.name}' duplicates inherited field",
                        field.location,
                        hint="use a distinct field name; inherited fields are already present",
                    )

    def _check_signature_value_types(self, fn: FunctionDecl) -> None:
        for param in fn.params:
            self._reject_unsupported_receiver_name(
                param.name,
                f"function '{fn.name}': parameter",
                param.location,
            )
            self._check_value_storage_type(
                self._resolve_type(param.type_expr),
                f"parameter '{param.name}'",
                param.location,
            )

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

    def _check_value_storage_type(
        self,
        ty: VelaType,
        subject: str,
        location: SourceLocation | None,
    ) -> None:
        if not isinstance(ty, VoidType):
            return
        raise SemanticError(
            f"{subject} cannot have type U0",
            location,
            hint="use U0 only as a function return type or inside Ptr<U0>",
        )

    def _check_function(self, fn: FunctionDecl) -> None:
        if fn.is_skeleton:
            return
        self._current_func = fn
        self.scopes.push(fn.name)
        seen_params: set[str] = set()
        for p in fn.params:
            if self._current_class is not None and p.name == _IMPLICIT_RECEIVER_NAME:
                raise SemanticError(
                    f"function '{fn.name}': parameter name 'self' is reserved for the current object",
                    p.location,
                    hint="rename the parameter; 'self' is the implicit receiver inside class methods",
                )
            self._reject_unsupported_receiver_name(
                p.name,
                f"function '{fn.name}': parameter",
                p.location,
            )
            if p.name in seen_params:
                raise SemanticError(
                    f"function '{fn.name}': duplicate parameter '{p.name}'",
                    p.location,
                )
            seen_params.add(p.name)
            pty = self._resolve_type(p.type_expr)
            self._check_value_storage_type(pty, f"parameter '{p.name}'", p.location)
            self.scopes.define(p.name, Symbol(name=p.name, type=pty, kind="param"))
        current_class = self.class_decls.get(self._current_class) if self._current_class else None
        if current_class is not None and fn is current_class.on_alloc:
            self._check_base_initializer(current_class, fn)
        for stmt in fn.body:
            self._check_stmt(stmt)
        expected = self._resolve_type(fn.return_type)
        if not isinstance(expected, VoidType) and not self._block_always_returns(fn.body):
            raise SemanticError(
                f"function '{fn.name}' must return {expected} on all paths",
                fn.location,
                hint="add a return statement or change the function return type to U0",
            )
        self.scopes.pop()
        self._current_func = None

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
            return (
                self._is_canonical_true(stmt.condition)
                and self._block_always_returns(stmt.body)
            )
        if isinstance(stmt, ForStmt):
            condition_always_true = (
                stmt.condition is None
                or (
                    self._is_canonical_true(stmt.condition)
                )
            )
            return condition_always_true and self._block_always_returns(stmt.body)
        return False

    def _is_canonical_true(self, expr: Expr | None) -> bool:
        # Bounded source proof, never an assumption based on the name `true`.
        declaration = getattr(expr, "resolved_declaration", None)
        if not any(declaration is node for node in self.boolean_declarations.values()):
            return False
        constructor = self.class_decls[BOOL_KEY].on_alloc
        if constructor is None or len(constructor.body) != 1:
            return False
        assignment = constructor.body[0]
        if not (isinstance(assignment, Assignment) and assignment.op == "="
                and isinstance(assignment.value, IdentifierExpr)):
            return False
        target = assignment.target
        payload_target = (isinstance(target, IdentifierExpr) and target.name == "value") or (
            isinstance(target, FieldAccessExpr) and target.field_name == "value"
            and isinstance(target.obj, IdentifierExpr) and target.obj.name == "self")
        if not payload_target:
            return False
        arguments = dict(declaration.initializer.kwargs)
        value = arguments.get(assignment.value.name)
        payload = self._int_literal_value(value) if value is not None else None
        return payload is not None and payload != 0

    def _check_class(self, cls: ClassDecl) -> None:
        self._current_class = cls.key
        ct = self.class_types.get(cls.key)
        self.scopes.push(cls.name)
        # implicit receiver pointer
        if ct:
            self.scopes.define("self", Symbol(
                name="self", type=self._class_reference(ct, cls.name), kind="param",
            ))
        # fields accessible via self
        for field_name, field_type in self._collect_class_fields(cls.key):
            owner, fld = self._field_declaration(cls.key, field_name)
            self.scopes.define(field_name, Symbol(
                name=field_name,
                type=field_type,
                kind="var",
                class_name=owner.key,
                visible=self._field_is_public(fld),
                owner=self._namespace_of(owner.key),
            ))

        self._check_class_method_overrides(cls)
        self._check_skeleton_signatures(cls)

        if cls.on_alloc:
            self._check_function(cls.on_alloc)
        if cls.on_free:
            self._check_function(cls.on_free)
        for m in cls.methods:
            self._check_function(m)

        self.scopes.pop()
        self._current_class = None

    def _check_class_method_overrides(self, cls: ClassDecl) -> None:
        parent = self.class_parent(cls)
        if parent is None:
            return
        for method in cls.methods:
            parent_method = self._find_method_decl(parent, method.name)
            if parent_method is None:
                continue
            parent_owner = parent_method.key.rsplit(".", 1)[0]
            if not self._method_is_public(parent_method) and not self._sees_privates_of(
                    self._namespace_of(parent_owner)):
                # It would silently take over the slot of a method this module cannot see.
                raise SemanticError(
                    f"method '{method.name}' of class '{cls.name}' has the name of the private method "
                    f"'{parent_method.name}' of class {self.class_types[parent_owner]}, "
                    f"which module '{self._current_ns.key}' cannot see",
                    method.location,
                    hint="rename the method, or mark the parent's method [[visible]]",
                )
            expected_ret = self._resolve_type(parent_method.return_type)
            actual_ret = self._resolve_type(method.return_type)
            expected_params = [self._resolve_type(p.type_expr) for p in parent_method.params]
            actual_params = [self._resolve_type(p.type_expr) for p in method.params]
            if actual_ret == expected_ret and actual_params == expected_params:
                continue
            raise SemanticError(
                f"class '{cls.name}' method '{method.name}' must match inherited "
                f"signature {expected_ret}({', '.join(str(p) for p in expected_params)})",
                method.location,
                hint="overridden methods must keep the same return type and parameter types",
            )

    def _check_skeleton_signatures(self, cls: ClassDecl) -> None:
        if cls.parent_key not in self.type_decls:
            return
        parent_type = self.type_decls[cls.parent_key]
        methods = {method.name: method for method in cls.methods}
        for skeleton in parent_type.methods:
            if not skeleton.is_skeleton:
                continue
            impl = methods.get(skeleton.name)
            if impl is None:
                continue
            expected_ret = self._resolve_type(skeleton.return_type)
            actual_ret = self._resolve_type(impl.return_type)
            expected_params = [self._resolve_type(p.type_expr) for p in skeleton.params]
            actual_params = [self._resolve_type(p.type_expr) for p in impl.params]
            if actual_ret == expected_ret and actual_params == expected_params:
                continue
            raise SemanticError(
                f"class '{cls.name}' method '{impl.name}' must match skeleton "
                f"signature {expected_ret}({', '.join(str(p) for p in expected_params)}) "
                f"from type '{parent_type.name}'",
                impl.location,
                hint="use the same return type and parameter types as the skeleton method",
            )

    def _warn_unused_value(self, expr: Expr, ty: VelaType) -> None:
        """Warn about an expression statement whose value is thrown away.

        A call whose result is not U0 has its return value ignored; an expression with
        no call, Init, Malloc or increment anywhere inside it does nothing at all.
        """
        if isinstance(expr, (CallExpr, MethodCallExpr, InitExpr, MallocExpr)):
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
        if isinstance(expr, (CallExpr, MethodCallExpr, MultiDispatchExpr, InitExpr, MallocExpr)):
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
            if isinstance(receiver, PtrType_):
                receiver = receiver.inner
            prefix = f"{receiver}." if isinstance(receiver, ClassType) else ""
            return f"{prefix}{expr.method}()"
        if isinstance(expr, CallExpr) and isinstance(expr.callee, IdentifierExpr):
            return f"{expr.callee.name}()"
        if isinstance(expr, InitExpr):
            return f"Init<{expr.class_name}>()"
        if isinstance(expr, MallocExpr):
            return "Malloc()"
        return "the call"

    def _check_stmt(self, stmt: Stmt) -> None:
        if isinstance(stmt, VarDecl):
            if self._current_class is not None and stmt.name == _IMPLICIT_RECEIVER_NAME:
                raise SemanticError(
                    "local variable name 'self' is reserved for the current object",
                    stmt.location,
                    hint="rename the local; 'self' is the implicit receiver inside class methods",
                )
            self._reject_unsupported_receiver_name(
                stmt.name,
                "local variable",
                stmt.location,
            )
            ty = self._resolve_type(stmt.type_expr)
            self._check_value_storage_type(ty, f"local variable '{stmt.name}'", stmt.location)
            if stmt.initializer:
                init_ty = self._check_expr(stmt.initializer)
                # Canonical Bool references only accept Bool objects (or null).
                if (
                    is_bool_like(ty)
                    and not is_bool_like(init_ty)
                    and not self._argument_compatible(ty, init_ty, stmt.initializer)
                ):
                    raise SemanticError(
                        f"cannot initialise Bool from {init_ty}; "
                        "use true, false, or a comparison",
                        getattr(stmt.initializer, "location", None),
                    )
                self._check_initializer_compatible(ty, init_ty, stmt.initializer)
            existing = self.scopes.current.lookup_local(stmt.name)
            if existing is not None:
                raise SemanticError(
                    f"duplicate local declaration '{stmt.name}'",
                    stmt.location,
                    hint=f"'{stmt.name}' is already declared in this scope",
                )
            self.scopes.define(stmt.name, Symbol(name=stmt.name, type=ty, kind="var"))
        elif isinstance(stmt, Assignment):
            if not self._is_lvalue_expr(stmt.target):
                raise SemanticError(
                    f"assignment '{stmt.op}' requires an assignable target",
                    getattr(stmt.target, "location", None),
                    span=self._expr_span(stmt.target),
                    hint="assign to a variable, field, pointer dereference, or indexed pointer element",
                )
            target_ty = self._check_expr(stmt.target, object_ok=True)
            if isinstance(target_ty, (ClassType, TypeDeclType)):
                self._check_object_copy(stmt, target_ty)
                return
            self._reject_static_write(stmt.target)
            value_ty = self._check_expr(stmt.value)
            if (
                is_bool_like(target_ty)
                and not is_bool_like(value_ty)
                and not self._argument_compatible(target_ty, value_ty, stmt.value)
            ):
                raise SemanticError(
                    f"cannot assign {value_ty} to Bool; "
                    "use true, false, or a comparison",
                    getattr(stmt.value, "location", None),
                )
            if not self._argument_compatible(target_ty, value_ty, stmt.value):
                raise SemanticError(
                    f"cannot assign {self._mismatch_source_name(target_ty, value_ty)} to {target_ty}",
                    getattr(stmt.value, "location", None),
                    span=self._expr_span(stmt.value),
                    hint=self._conversion_hint(target_ty, value_ty),
                )
        elif isinstance(stmt, ReturnStmt):
            expected = self._resolve_type(self._current_func.return_type) if self._current_func else U0
            if stmt.value:
                actual = self._check_expr(stmt.value)
                if isinstance(expected, VoidType):
                    raise SemanticError(
                        f"function '{self._current_func.name if self._current_func else '<unknown>'}' "
                        "returns U0 and must not return a value",
                        getattr(stmt.value, "location", None),
                        span=self._expr_span(stmt.value),
                        hint="use 'ret;' or change the function return type",
                    )
                if not self._argument_compatible(expected, actual, stmt.value):
                    raise SemanticError(
                        f"function '{self._current_func.name if self._current_func else '<unknown>'}' "
                        f"returns {expected}, got {self._mismatch_source_name(expected, actual)}",
                        getattr(stmt.value, "location", None),
                        span=self._expr_span(stmt.value),
                        hint=self._conversion_hint(
                            expected, actual,
                            "return a value compatible with the function declaration",
                        ),
                    )
            elif not isinstance(expected, VoidType):
                raise SemanticError(
                    f"function '{self._current_func.name if self._current_func else '<unknown>'}' "
                    f"must return {expected}",
                    getattr(stmt, "location", None),
                    span=self._location_span(getattr(stmt, "location", None), len("ret")),
                    hint="return a value or change the function return type to U0",
                )
        elif isinstance(stmt, IfStmt):
            cond_ty = self._check_expr(stmt.condition)
            if not is_bool_like(cond_ty):
                raise SemanticError(
                    f"if condition must be Bool, got {cond_ty}; "
                    "use a comparison (e.g. x != 0)",
                    getattr(stmt.condition, "location", None),
                )
            self._check_scoped_statements(stmt.then_body, "if")
            self._check_scoped_statements(stmt.else_body, "else")
        elif isinstance(stmt, ForStmt):
            self.scopes.push("for")
            try:
                if stmt.init:
                    self._check_stmt(stmt.init)
                if stmt.condition:
                    cond_ty = self._check_expr(stmt.condition)
                    if not is_bool_like(cond_ty):
                        raise SemanticError(
                            f"for condition must be Bool, got {cond_ty}; "
                            "use a comparison (e.g. i < n)",
                            getattr(stmt.condition, "location", None),
                        )
                if stmt.update:
                    self._check_stmt(stmt.update)
                for s in stmt.body:
                    self._check_stmt(s)
            finally:
                self.scopes.pop()
        elif isinstance(stmt, WhileStmt):
            cond_ty = self._check_expr(stmt.condition)
            if not is_bool_like(cond_ty):
                raise SemanticError(
                    f"while condition must be Bool, got {cond_ty}; "
                    "use a comparison (e.g. x != 0)",
                    getattr(stmt.condition, "location", None),
                )
            self._check_scoped_statements(stmt.body, "while")
        elif isinstance(stmt, ExprStmt):
            if stmt.expr:
                self._warn_unused_value(stmt.expr, self._check_expr(stmt.expr))
        elif isinstance(stmt, FreeStmt):
            if stmt.expr:
                expr_ty = self._check_expr(stmt.expr)
                if not isinstance(expr_ty, PtrType_):
                    raise SemanticError(
                        f"Free expects a pointer, got {expr_ty}",
                        getattr(stmt.expr, "location", None),
                        span=self._expr_span(stmt.expr),
                        hint="only values returned by Malloc, Init<T>, null, or pointer expressions can be freed",
                    )
        elif isinstance(stmt, PrintStmt):
            if stmt.fmt is not None:
                raise SemanticError(
                    "Print expects 1 argument, got 2",
                    getattr(stmt.fmt, "location", None),
                    span=self._expr_span(stmt.fmt),
                    hint="Print currently supports only Print(value)",
                )
            if stmt.value:
                self._check_expr(stmt.value)
        elif isinstance(stmt, AsmBlock):
            self._check_asm_block(stmt)

    def _check_scoped_statements(self, statements: list[Stmt], name: str) -> None:
        self.scopes.push(name)
        try:
            for statement in statements:
                self._check_stmt(statement)
        finally:
            self.scopes.pop()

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
            self._reject_unsupported_receiver_name(
                binding.variable,
                "ASM binding variable",
                binding.location,
            )
            sym = self._lookup_name(binding.variable, binding.location)
            if sym is None or sym.kind not in {"var", "param"}:
                raise self._undefined_name_error(
                    "ASM binding variable",
                    binding.variable,
                    binding.location,
                    self._location_span(binding.location, len(binding.variable)),
                    self.scopes.visible_names(kinds={"var", "param"}),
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
                        f"field '{name}' of class {self.class_types[sym.class_name]}", sym.owner, location,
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
            for ns in scope.glob_modules if isinstance(scope, ModuleScope) else ():
                member = ns.members.get(name)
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

    def _reject_module_member_access(self, obj: Expr | None, member: str) -> None:
        """`geo.Area()`: '.' reaches into objects only; modules use '::'."""
        if not isinstance(obj, IdentifierExpr):
            return
        sym = self._lookup_name(obj.name, obj.location)
        if sym is not None and sym.kind in {"module", "folder"}:
            raise SemanticError(
                f"'{obj.name}' is a {sym.kind}, not an object; '.' reaches fields and methods of objects",
                obj.location,
                span=self._expr_span(obj, len(obj.name)),
                hint=f"use {obj.name}::{member}",
            )

    def _valid_asm_register(self, register: str) -> bool:
        if not register.startswith("R") or not register[1:].isdigit():
            return False
        return 0 <= int(register[1:]) <= 9

    def _check_object_copy(self, stmt: Assignment, target_ty: VelaType) -> None:
        """`*y = *x;` copies the fields of two objects of the same static class."""
        if stmt.op != "=":
            raise SemanticError(
                f"operator '{stmt.op}' cannot be applied to a {target_ty} object",
                stmt.location,
                span=self._expr_span(stmt.target),
                hint="objects are used by reference; only `*y = *x;` copies an object",
            )
        if isinstance(target_ty, TypeDeclType):
            raise SemanticError(
                f"cannot copy through type '{target_ty}': a type has no fields",
                stmt.location,
                span=self._expr_span(stmt.target),
                hint="copy through references of the objects' class",
            )
        operand = stmt.target.operand if isinstance(stmt.target, DerefExpr) else None
        if isinstance(operand, IdentifierExpr) and getattr(operand, "is_static_object", False):
            raise SemanticError(
                f"static object '{operand.name}' is immutable and has no writable binding address",
                stmt.location,
                span=self._expr_span(stmt.target),
            )
        value_ty = self._check_expr(stmt.value, object_ok=True)
        if not isinstance(value_ty, ClassType):
            raise SemanticError(
                f"cannot assign {value_ty} to a {target_ty} object; objects are used by reference",
                getattr(stmt.value, "location", None),
                span=self._expr_span(stmt.value),
                hint="copy an object with `*y = *x;`, or assign the reference itself",
            )
        if value_ty != target_ty:
            raise SemanticError(
                f"cannot copy a {value_ty} object into a {target_ty} object; "
                "an object copy requires the same class",
                stmt.location,
                span=self._expr_span(stmt.value),
                hint="copy between references of the same static class (no slicing)",
            )
        stmt.copied_class = target_ty

    def _check_expr(self, expr: Expr, *, object_ok: bool = False) -> VelaType:
        """Type of ``expr``. An object (`*x` of class type) is a value only where ``object_ok``."""
        ty = self._check_expr_type(expr)
        if isinstance(ty, (ClassType, TypeDeclType)) and not object_ok:
            raise SemanticError(
                f"a {ty} object cannot be used as a value; objects are used by reference",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint="use the reference itself, or copy fields with `*y = *x;`",
            )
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
            expr.inferred_type = I16 if expr.value <= 0x7FFF else U16
            return expr.inferred_type
        if isinstance(expr, FloatLiteral):
            expr.inferred_type = F16
            return F16
        if isinstance(expr, StringLiteral):
            if expr.value not in self.string_labels:
                self.string_labels[expr.value] = f"__str_{len(self.string_labels) + 1}"
                self.string_literals.append(expr.value)
            expr.inferred_type = PtrType_(inner=U8)
            return expr.inferred_type
        if isinstance(expr, CharLiteral):
            if ord(expr.value) > 0xFF:
                raise SemanticError(
                    f"char literal U+{ord(expr.value):04X} is outside the U8 range",
                    expr.location,
                    span=self._expr_span(expr),
                    hint="Char is U8; use a character with codepoint 0..255",
                )
            expr.inferred_type = U8
            return U8
        if isinstance(expr, NullLiteral):
            expr.inferred_type = NULL_PTR
            return NULL_PTR
        if isinstance(expr, IdentifierExpr):
            self._reject_unsupported_receiver_name(
                expr.name,
                "receiver",
                expr.location,
                self._expr_span(expr, len(expr.name)),
            )
            sym = self._lookup_name(expr.name, expr.location)
            if sym is None:
                raise self._undefined_name_error(
                    "identifier",
                    expr.name,
                    expr.location,
                    self._expr_span(expr, len(expr.name)),
                    self.scopes.visible_names(),
                )
            if sym.kind in {"module", "folder"}:
                raise SemanticError(
                    f"'{expr.name}' is a {sym.kind}, not a value",
                    expr.location,
                    span=self._expr_span(expr, len(expr.name)),
                    hint=f"reach its elements with a path: {expr.name}::Name",
                )
            if sym.kind not in {"var", "param"}:
                raise SemanticError(
                    f"'{expr.name}' is a {sym.kind}, not a value",
                    expr.location,
                    span=self._expr_span(expr, len(expr.name)),
                    hint="use variables, parameters, fields, or call functions with parentheses",
                )
            if sym.class_name is not None and not self._accessible(sym):
                raise self._private_error(
                    f"field '{expr.name}' of class {self.class_types[sym.class_name]}", sym.owner,
                    expr.location, self._expr_span(expr, len(expr.name)),
                )
            expr.inferred_type = sym.type
            expr.resolved_declaration = sym.declaration
            expr.is_static_object = sym.is_static
            expr.key = sym.declaration.key if sym.is_global else None
            return sym.type
        if isinstance(expr, BinaryExpr):
            lt = self._check_expr(expr.left)
            rt = self._check_expr(expr.right)
            if expr.op in ("==", "!=", "<", ">", "<=", ">="):
                self._check_comparison_operands(expr.op, lt, rt, expr)
                expr.inferred_type = self._boolean_type()
            elif expr.op in ("&&", "||"):
                if not is_bool_like(lt):
                    raise SemanticError(
                        f"left operand of '{expr.op}' must be Bool, got {lt}",
                        getattr(expr.left, "location", None),
                    )
                if not is_bool_like(rt):
                    raise SemanticError(
                        f"right operand of '{expr.op}' must be Bool, got {rt}",
                        getattr(expr.right, "location", None),
                    )
                expr.inferred_type = self._boolean_type()
            elif expr.op in ("+", "-", "*", "/", "%"):
                self._check_arithmetic_operands(expr.op, lt, rt, expr)
                result_ty = self._numeric_common_type(lt, rt, expr.left, expr.right)
                if result_ty is None:
                    raise SemanticError(
                        f"operator '{expr.op}' requires compatible numeric operands, "
                        f"got {lt} and {rt}",
                        getattr(expr, "location", None),
                        span=self._expr_span(expr),
                        hint="use Cast<T>(expr) when signedness conversion is intentional",
                    )
                expr.inferred_type = result_ty
            elif isinstance(lt, FloatType) or isinstance(rt, FloatType):
                expr.inferred_type = F16
            elif isinstance(lt, PtrType_):
                expr.inferred_type = lt
            else:
                expr.inferred_type = lt if lt.size() >= rt.size() else rt
            return expr.inferred_type
        if isinstance(expr, UnaryExpr):
            ot = self._check_expr(expr.operand)
            if expr.op == "!":
                if not is_bool_like(ot):
                    raise SemanticError(
                        f"operand of '!' must be Bool, got {ot}",
                        getattr(expr.operand, "location", None),
                    )
                expr.inferred_type = self._boolean_type()
            elif expr.op in ("post++", "post--"):
                self._reject_static_write(expr.operand)
                if not self._is_lvalue_expr(expr.operand):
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
                expr.inferred_type = ot
            else:
                if expr.op == "-" and not ot.is_numeric():
                    raise SemanticError(
                        f"operator '-' requires a numeric operand, got {ot}",
                        getattr(expr.operand, "location", None),
                        span=self._expr_span(expr.operand),
                        hint="use unary '-' only with integer or F16 values",
                    )
                if expr.op == "-" and isinstance(expr.operand, IntLiteral):
                    value = -expr.operand.value
                    if not self._int_literal_fits(value, I16):
                        raise SemanticError(
                            f"integer literal {value} is outside the I16 range",
                            expr.location,
                            span=self._expr_span(expr),
                            hint="use a value between -32768 and 32767",
                        )
                    expr.inferred_type = I16
                    return I16
                expr.inferred_type = ot
            return expr.inferred_type
        if isinstance(expr, CallExpr):
            if not isinstance(expr.callee, IdentifierExpr):
                raise SemanticError(
                    "call target must be a function name",
                    getattr(expr.callee, "location", None),
                    span=self._expr_span(expr.callee) if expr.callee else None,
                )
            self._reject_unsupported_receiver_name(
                expr.callee.name,
                "function",
                expr.callee.location,
                self._expr_span(expr.callee, len(expr.callee.name)),
            )
            sym = self._lookup_name(expr.callee.name, expr.callee.location)
            arg_types = [self._check_expr(a) for a in expr.args]
            if sym is None:
                raise self._undefined_name_error(
                    "function",
                    expr.callee.name,
                    expr.callee.location,
                    self._expr_span(expr.callee, len(expr.callee.name)),
                    self.scopes.visible_names(kinds={"func"}),
                )
            if sym.kind != "func":
                raise SemanticError(
                    f"'{expr.callee.name}' is a {sym.kind}, not a function",
                    expr.callee.location,
                    span=self._expr_span(expr.callee, len(expr.callee.name)),
                )
            self._check_call_arity(expr.callee.name, len(sym.params), len(expr.args), expr)
            self._check_argument_types(expr.callee.name, sym.params, arg_types, expr.args)
            expr.callee.key = sym.declaration.key
            expr.inferred_type = sym.return_type
            return sym.return_type
        if isinstance(expr, MethodCallExpr):
            self._reject_module_member_access(expr.obj, f"{expr.method}()")
            obj_type = self._check_expr(expr.obj, object_ok=True)
            for a in expr.args:
                self._check_expr(a)
            # reject method calls on bare primitive types
            actual = obj_type
            if isinstance(actual, PtrType_):
                actual = actual.inner
            if actual in _PRIMITIVE_TO_BOXED:
                boxed = _PRIMITIVE_TO_BOXED[actual]
                raise SemanticError(
                    f"primitive type '{actual}' has no methods; "
                    f"use the boxed type '{boxed}' instead",
                    getattr(expr, 'location', None),
                )
            # resolve return type from class methods if possible
            cls_type = None
            if isinstance(obj_type, PtrType_) and isinstance(obj_type.inner, (ClassType, TypeDeclType)):
                cls_type = obj_type.inner
            elif isinstance(obj_type, ClassType):
                cls_type = obj_type
            if cls_type:
                method_decl = self._find_method_decl(cls_type.name, expr.method)
                if method_decl is None:
                    candidates = self._class_method_names(cls_type.name)
                    raise self._undefined_name_error(
                        "method",
                        expr.method,
                        expr.method_location or expr.location,
                        self._location_span(expr.method_location or expr.location, len(expr.method)),
                        candidates,
                        owner=f"type '{cls_type}'",
                    )
                arg_types = [getattr(a, "inferred_type", None) or self._check_expr(a) for a in expr.args]
                param_types = [self._resolve_type(p.type_expr) for p in method_decl.params]
                self._check_call_arity(
                    f"{cls_type}.{expr.method}",
                    len(param_types),
                    len(expr.args),
                    expr,
                )
                self._check_argument_types(
                    f"{cls_type}.{expr.method}",
                    param_types,
                    arg_types,
                    expr.args,
                )
                self._check_method_access(method_decl, expr.method_location or expr.location)
                ret = self._resolve_type(method_decl.return_type)
                expr.inferred_type = ret
                return ret
            raise SemanticError(
                f"method call requires a class instance, got {obj_type}",
                getattr(expr.obj, "location", None),
                span=self._expr_span(expr.obj),
                hint="use methods only on class values or Ptr<Class> values",
            )
        if isinstance(expr, FieldAccessExpr):
            self._reject_module_member_access(expr.obj, expr.field_name)
            ot = self._check_expr(expr.obj, object_ok=True)
            # reject field access on bare primitive types
            actual = ot
            if isinstance(actual, PtrType_):
                actual = actual.inner
            if actual in _PRIMITIVE_TO_BOXED:
                boxed = _PRIMITIVE_TO_BOXED[actual]
                raise SemanticError(
                    f"primitive type '{actual}' has no fields; "
                    f"use the boxed type '{boxed}' instead",
                    getattr(expr, 'location', None),
                )
            expr.inferred_type = I16
            if isinstance(ot, PtrType_) and isinstance(ot.inner, ClassType):
                class_type = self.class_types.get(ot.inner.name, ot.inner)
                for fn, ft in class_type.fields:
                    if fn == expr.field_name:
                        owner, fld = self._field_declaration(class_type.name, fn)
                        ns = self._namespace_of(owner.key)
                        if not self._field_is_public(fld) and not self._sees_privates_of(ns):
                            raise self._private_error(
                                f"field '{fn}' of class {self.class_types[owner.key]}", ns,
                                expr.field_location or expr.location,
                            )
                        expr.inferred_type = ft
                        return ft
                raise self._undefined_name_error(
                    "field",
                    expr.field_name,
                    expr.field_location or expr.location,
                    self._location_span(expr.field_location or expr.location, len(expr.field_name)),
                    [name for name, _ in class_type.fields],
                    owner=f"type '{ot.inner}'",
                )
            raise SemanticError(
                f"field access requires a class instance, got {ot}",
                getattr(expr.obj, "location", None),
                span=self._expr_span(expr.obj),
                hint="use fields only on class values or Ptr<Class> values",
            )
        if isinstance(expr, IndexExpr):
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
            if not isinstance(index_ty, IntType):
                raise SemanticError(
                    f"pointer index must be an integer, got {index_ty}",
                    getattr(expr.index, "location", None),
                    span=self._expr_span(expr.index),
                    hint="use an integer byte or element offset",
                )
            expr.inferred_type = ot.inner
            return expr.inferred_type
        if isinstance(expr, DerefExpr):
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
            expr.inferred_type = ot.inner
            return expr.inferred_type
        if isinstance(expr, AddressOfExpr):
            ot = self._check_expr(expr.operand, object_ok=True)
            if isinstance(expr.operand, IdentifierExpr):
                self._reject_static_write(expr.operand)
            if isinstance(expr.operand, IdentifierExpr):
                sym = self._lookup_name(expr.operand.name, expr.operand.location)
                resolves_to_current_field = (
                    sym is not None
                    and self._current_class is not None
                    and sym.class_name == self._current_class
                )
                if sym and not sym.is_global and not resolves_to_current_field:
                    raise SemanticError(
                        f"cannot take address of local or parameter '{expr.operand.name}'; "
                        "only globals, fields, dereferences and indexed pointers are addressable",
                        expr.location,
                    )
            elif not isinstance(expr.operand, (DerefExpr, FieldAccessExpr, IndexExpr)):
                raise SemanticError(
                    "address-of requires an addressable expression",
                    expr.location,
                )
            expr.inferred_type = PtrType_(inner=ot)
            return expr.inferred_type
        if isinstance(expr, InitExpr):
            visible_class = self._lookup_name(expr.class_name, expr.location)
            if visible_class is None or visible_class.kind != "class":
                raise self._undefined_name_error(
                    "class",
                    expr.class_name,
                    expr.location,
                    self._location_span(expr.location, len("Init")),
                    self.scopes.visible_names(kinds={"class"}),
                )
            ct = self.class_types.get(visible_class.type.name, visible_class.type)
            expr.class_key = ct.name
            self._check_init_args(expr)
            # bool.vl itself must build true/false with Init<Bool>; everyone else uses them.
            if ct.is_boolean and self._current_ns is not None and self._current_ns.key != "::".join(BOOL_MODULE):
                self.diagnostics.warn(
                    "explicit Init<Bool> creates a separate mutable Bool; use true or false",
                    expr.location,
                    hint="use the shared true or false objects (Bool flag = true;) or a comparison",
                )
            expr.inferred_type = self._class_reference(ct, expr.class_name)
            return expr.inferred_type
        if isinstance(expr, MallocExpr):
            size_ty = self._check_expr(expr.size)
            if not isinstance(size_ty, IntType):
                raise SemanticError(
                    f"Malloc size must be an integer, got {size_ty}",
                    getattr(expr.size, "location", None),
                    span=self._expr_span(expr.size),
                    hint="pass the allocation size in bytes as an integer expression",
                )
            literal_size = self._int_literal_value(expr.size)
            if literal_size is not None and literal_size < 0:
                raise SemanticError(
                    f"Malloc size must be non-negative, got {literal_size}",
                    getattr(expr.size, "location", None),
                    span=self._expr_span(expr.size),
                    hint="pass a non-negative byte count",
                )
            expr.inferred_type = PtrType_(inner=VoidType())
            return expr.inferred_type
        if isinstance(expr, SizeOfExpr):
            self._resolve_type(expr.target_type)
            expr.inferred_type = U16
            return U16
        if isinstance(expr, CastExpr):
            source_ty = self._check_expr(expr.operand) if expr.operand else U0
            target_ty = self._resolve_type(expr.target_type)
            if isinstance(source_ty, FloatType) != isinstance(target_ty, FloatType):
                raise SemanticError(
                    f"cannot cast {source_ty} to {target_ty}",
                    getattr(expr, "location", None),
                    span=self._expr_span(expr),
                    hint="integer and pointer conversions to or from F16 are not supported by the CPU backend",
                )
            expr.inferred_type = target_ty
            return expr.inferred_type
        if isinstance(expr, MultiDispatchExpr):
            arg_types = [self._check_expr(arg) for arg in expr.args]
            target_types: list[ClassType | TypeDeclType] = []
            for t in expr.targets:
                target_ty = self._check_expr(t, object_ok=True)
                if is_object_reference(target_ty):
                    target_ty = target_ty.inner
                if not isinstance(target_ty, (ClassType, TypeDeclType)):
                    raise SemanticError(
                        f"multi-dispatch target must be a class instance, got {target_ty}",
                        getattr(t, "location", None),
                        span=self._expr_span(t),
                        hint="use {a, b}.method(...) only with class values",
                    )
                target_types.append(target_ty)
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
            method_decl = self._find_method_decl(owner.name, expr.method)
            self._check_method_access(method_decl, expr.location)
            ret = self._resolve_type(method_decl.return_type)
            if ret != U0:
                raise SemanticError(
                    f"multi-dispatch method '{owner}.{expr.method}' must return U0, got {ret}",
                    expr.location,
                    span=self._expr_span(expr),
                    hint="a multi-dispatch call discards results, so its method shall return U0",
                )
            param_types = [self._resolve_type(p.type_expr) for p in method_decl.params]
            self._check_call_arity(f"{owner}.{expr.method}", len(param_types), len(expr.args), expr)
            self._check_argument_types(f"{owner}.{expr.method}", param_types, arg_types, expr.args)
            expr.owner_key = owner.name
            expr.inferred_type = U0
            return U0
        raise SemanticError(
            f"unsupported expression node {type(expr).__name__}",
            getattr(expr, "location", None),
            span=self._expr_span(expr),
        )

    def _expr_span(self, expr: Expr, width: int = 1) -> SourceSpan | None:
        if getattr(expr, "span", None) is not None:
            return expr.span
        return self._location_span(getattr(expr, "location", None), width)

    def _location_span(self, location: SourceLocation | None, width: int = 1) -> SourceSpan | None:
        if location is None:
            return None
        return SourceSpan.from_location(location, width)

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
        if owner:
            message = f"{owner} has no {subject}"
        else:
            message = f"undefined {subject}"
        hint = did_you_mean(name, candidates)
        if hint is None:
            hint = "check the spelling, declaration order, and imports"
        return SemanticError(message, location, span=span, hint=hint)

    def _check_call_arity(
        self,
        callable_name: str,
        expected: int,
        actual: int,
        expr: Expr,
    ) -> None:
        if expected == actual:
            return
        noun = "argument" if expected == 1 else "arguments"
        raise SemanticError(
            f"{callable_name} expects {expected} {noun}, got {actual}",
            getattr(expr, "location", None),
            span=self._expr_span(expr),
            hint="adjust the argument list to match the declaration",
        )

    def _check_argument_types(
        self,
        callable_name: str,
        expected: list[VelaType],
        actual: list[VelaType],
        args: list[Expr],
    ) -> None:
        for idx, (expected_ty, actual_ty) in enumerate(zip(expected, actual), start=1):
            if self._argument_compatible(expected_ty, actual_ty, args[idx - 1]):
                continue
            raise SemanticError(
                f"argument {idx} of {callable_name} expects {expected_ty}, "
                f"got {self._mismatch_source_name(expected_ty, actual_ty)}",
                getattr(args[idx - 1], "location", None),
                span=self._expr_span(args[idx - 1]),
                hint=self._conversion_hint(expected_ty, actual_ty),
            )

    def _check_global_initializer_static(
        self,
        name: str,
        ty: VelaType,
        expr: Expr,
    ) -> None:
        if self._is_static_global_initializer(ty, expr):
            return
        raise SemanticError(
            f"global initializer for '{name}' must be a static literal",
            getattr(expr, "location", None),
            span=self._expr_span(expr),
            hint="use an integer, char, float, or null literal; initialize dynamic values in a function",
        )

    def _is_static_global_initializer(self, ty: VelaType, expr: Expr) -> bool:
        if isinstance(ty, IntType):
            return self._int_literal_value(expr) is not None
        if isinstance(ty, FloatType):
            return self._float_literal_value(expr) is not None
        if isinstance(ty, PtrType_):
            return (isinstance(expr, NullLiteral)
                    or isinstance(expr, IdentifierExpr) and getattr(expr, "is_static_object", False))
        return False

    def _reject_static_write(self, expr: Expr) -> None:
        root = expr
        while isinstance(root, FieldAccessExpr):
            root = root.obj
        if isinstance(root, IdentifierExpr) and getattr(root, "is_static_object", False):
            raise SemanticError(f"static object '{root.name}' is immutable and has no writable binding address",
                                expr.location, span=self._expr_span(expr))

    def _check_initializer_compatible(
        self,
        target: VelaType,
        source: VelaType,
        expr: Expr,
    ) -> None:
        if self._initializer_compatible(target, source, expr):
            return
        raise SemanticError(
            f"cannot initialise {target} from {self._mismatch_source_name(target, source)}",
            getattr(expr, "location", None),
            span=self._expr_span(expr),
            hint=self._conversion_hint(target, source),
        )

    def _initializer_compatible(self, target: VelaType, source: VelaType, expr: Expr) -> bool:
        if self._argument_compatible(target, source, expr):
            return True
        if is_bool_like(target):
            return is_bool_like(source)
        if not (
            isinstance(target, PtrType_)
            and isinstance(target.inner, ClassType)
            and not isinstance(source, PtrType_)
        ):
            return False
        # A primitive converts only when it is the whole constructor argument list.
        params = self._effective_on_alloc_params(target.inner.name)
        if len(params) != 1:
            return False
        expected = self._resolve_type(params[0].type_expr)
        return self._argument_compatible(expected, source, expr)

    def _is_lvalue_expr(self, expr: Expr) -> bool:
        return isinstance(expr, (IdentifierExpr, DerefExpr, FieldAccessExpr, IndexExpr))

    def _check_arithmetic_operands(
        self,
        op: str,
        left: VelaType,
        right: VelaType,
        expr: BinaryExpr,
    ) -> None:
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

    def _check_comparison_operands(
        self,
        op: str,
        left: VelaType,
        right: VelaType,
        expr: BinaryExpr,
    ) -> None:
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

        if is_bool_like(left) or is_bool_like(right):
            if is_bool_like(left) and is_bool_like(right):
                return
            raise SemanticError(
                f"operator '{op}' requires compatible operands, got {left} and {right}",
                getattr(expr, "location", None),
                span=self._expr_span(expr),
                hint="Bool values only compare with Bool values",
            )

        if left.is_numeric() and right.is_numeric():
            if self._numeric_common_type(left, right, expr.left, expr.right) is None:
                raise SemanticError(
                    f"operator '{op}' requires compatible operands, got {left} and {right}",
                    getattr(expr, "location", None),
                    span=self._expr_span(expr),
                    hint="use Cast<T>(expr) when signedness conversion is intentional",
                )
            return
        if self._argument_compatible(left, right, expr.right):
            return
        if self._argument_compatible(right, left, expr.left):
            return
        raise SemanticError(
            f"operator '{op}' requires compatible operands, got {left} and {right}",
            getattr(expr, "location", None),
            span=self._expr_span(expr),
            hint="compare values of compatible types or use Cast<T>(expr) intentionally",
        )

    def _find_method_decl(self, class_name: str, method_name: str) -> FunctionDecl | None:
        for method in self._visible_methods(class_name):
            if method.name == method_name:
                return method
        return None

    def _class_method_names(self, class_name: str) -> list[str]:
        return [method.name for method in self._visible_methods(class_name)]

    @staticmethod
    def _ancestors(ty: ClassType | TypeDeclType) -> list[ClassType | TypeDeclType]:
        """``ty`` and its ancestors, nearest first: a class, its `type` chain, then its parent class."""
        chain: list[ClassType | TypeDeclType] = []
        while ty is not None:
            chain.append(ty)
            if isinstance(ty, ClassType):
                interface = ty.interface
                while interface is not None:
                    chain.append(interface)
                    interface = interface.parent
            ty = ty.parent
        return chain

    def _dispatch_owner(self, targets: list[ClassType | TypeDeclType],
                        method: str) -> ClassType | TypeDeclType | None:
        """The nearest ancestor shared by every target, other than Storeable, that has ``method``."""
        shared = set.intersection(*(set(self._ancestors(ty)) for ty in targets[1:])) if len(targets) > 1 else None
        for candidate in self._ancestors(targets[0]):
            if candidate.name == STOREABLE_KEY or (shared is not None and candidate not in shared):
                continue
            if self._find_method_decl(candidate.name, method) is not None:
                return candidate
        return None

    def _visible_methods(self, owner: str) -> list[FunctionDecl]:
        """Methods callable on a reference to class or `type` ``owner``, nearest first.

        A `type` reference sees its skeletons, those of the types it extends,
        and Storeable's methods.
        """
        methods: list[FunctionDecl] = []
        if owner in self.type_decls:
            for td in reversed(self.inheritance.type_chain(owner)):
                methods.extend(td.methods)
            owner = self.inheritance.root
        cls_decl = self.class_decls.get(owner) if owner else None
        while cls_decl is not None:
            methods.extend(cls_decl.methods)
            parent = self.class_parent(cls_decl)
            cls_decl = self.class_decls.get(parent) if parent else None
        return methods

    def effective_on_alloc(self, class_name: str | None) -> ClassDecl | None:
        """The class whose OnAlloc constructs ``class_name``: its own, else the nearest ancestor's."""
        cls = self.class_decls.get(class_name) if class_name else None
        while cls is not None:
            if cls.on_alloc is not None:
                return cls
            parent = self.class_parent(cls)
            cls = self.class_decls.get(parent) if parent else None
        return None

    def _effective_on_alloc_params(self, class_name: str | None) -> list[ParamDecl]:
        owner = self.effective_on_alloc(class_name)
        return owner.on_alloc.params if owner is not None else []

    def _check_init_args(self, expr: InitExpr) -> None:
        self._check_named_args(
            f"Init<{expr.class_name}>",
            self._effective_on_alloc_params(expr.class_key),
            expr.kwargs,
            expr,
        )

    def _check_base_initializer(self, cls: ClassDecl, on_alloc: FunctionDecl) -> None:
        """Validate how an OnAlloc passes arguments to its direct parent's OnAlloc."""
        parent = cls.parent_key if cls.parent_key in self.class_decls else None
        initializer = on_alloc.base_init
        if initializer is None:
            params = self._effective_on_alloc_params(parent)
            if params:
                expected = ", ".join(f"{p.name}: {self._resolve_type(p.type_expr)}" for p in params)
                raise SemanticError(
                    f"OnAlloc of class '{cls.name}' requires an initializer for its parent: "
                    f": {cls.parent}({expected})",
                    on_alloc.location,
                    hint="write the initializer between the parameter list and the body",
                )
            return
        if parent is None:
            reason = (
                f"'{cls.name}' extends type '{cls.parent}'" if cls.parent_key in self.type_decls
                else f"'{cls.name}' has no explicit parent"
            )
            raise SemanticError(
                f"OnAlloc initializer requires an explicit parent class; {reason}",
                initializer.location,
                hint="remove the initializer; only a parent class has an OnAlloc to call",
            )
        named = self._lookup_name(initializer.class_name, initializer.location)
        if named is None or named.kind != "class" or named.type.name != parent:
            raise SemanticError(
                f"OnAlloc initializer names '{initializer.class_name}'; "
                f"the direct parent class '{cls.parent}' must be initialized here",
                initializer.location,
                hint=f"write : {cls.parent}(...)",
            )
        initializer.class_key = parent
        self._check_named_args(
            initializer.class_name,
            self._effective_on_alloc_params(parent),
            initializer.kwargs,
            initializer,
        )

    def _check_named_args(
        self,
        callable_name: str,
        expected_params: list[ParamDecl],
        kwargs: list[tuple[str, Expr]],
        node: ASTNode,
    ) -> None:
        """Check `name: value` arguments against OnAlloc parameters, in order."""
        self._check_call_arity(callable_name, len(expected_params), len(kwargs), node)
        expected_names = [param.name for param in expected_params]
        for idx, ((name, value_expr), param) in enumerate(zip(kwargs, expected_params), start=1):
            if name != param.name:
                hint = did_you_mean(name, expected_names)
                if hint is None:
                    hint = "named arguments follow the OnAlloc parameter order"
                raise SemanticError(
                    f"argument {idx} of {callable_name} is named '{name}', "
                    f"expected '{param.name}'",
                    getattr(value_expr, "location", None),
                    span=self._expr_span(value_expr),
                    hint=hint,
                )
            actual_ty = self._check_expr(value_expr)
            expected_ty = self._resolve_type(param.type_expr)
            if not self._argument_compatible(expected_ty, actual_ty, value_expr):
                raise SemanticError(
                    f"argument '{name}' of {callable_name} expects "
                    f"{expected_ty}, got {self._mismatch_source_name(expected_ty, actual_ty)}",
                    getattr(value_expr, "location", None),
                    span=self._expr_span(value_expr),
                    hint=self._conversion_hint(expected_ty, actual_ty),
                )

    @staticmethod
    def _mismatch_source_name(expected: VelaType, actual: VelaType) -> str:
        if isinstance(expected, PtrType_) and isinstance(expected.inner, ClassType):
            if isinstance(actual, ClassType):
                return f"{actual} class value"
        if str(actual) == str(expected) and actual != expected:
            # Same spelling, different entities: name the full path.
            inner = actual.inner if isinstance(actual, PtrType_) else actual
            if isinstance(inner, (ClassType, TypeDeclType)):
                return f"{actual} ({inner.name})"
        return str(actual)

    @staticmethod
    def _conversion_hint(
        expected: VelaType,
        actual: VelaType,
        default: str = "use Cast<T>(expr) only when the conversion is intentional",
    ) -> str:
        if isinstance(expected, PtrType_) and isinstance(expected.inner, ClassType):
            if isinstance(actual, ClassType):
                return "pass an object reference, not a dereferenced class layout"
        if is_object_reference(expected) and actual == NULL_PTR:
            return f"a Ptr<U0> value becomes an object reference only through Cast<{expected}>(expr)"
        if is_object_reference(expected) and is_object_reference(actual):
            return (f"only references to {expected} or to its descendants convert implicitly; "
                    f"use Cast<{expected}>(expr) to convert a reference to an ancestor or an unrelated class")
        return default

    def _numeric_common_type(
        self,
        left: VelaType,
        right: VelaType,
        left_expr: Expr,
        right_expr: Expr,
    ) -> VelaType | None:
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

    def _argument_compatible(self, expected: VelaType, actual: VelaType, expr: Expr) -> bool:
        literal_value = self._int_literal_value(expr)
        if isinstance(expected, IntType) and isinstance(actual, IntType) and literal_value is not None:
            return self._int_literal_fits(literal_value, expected)
        if types_compatible(expected, actual):
            return True
        # The `null` literal itself converts to every pointer and reference;
        # other Ptr<U0> values need Cast to become object references.
        return isinstance(expr, NullLiteral) and isinstance(expected, PtrType_)

    def _int_literal_value(self, expr: Expr) -> int | None:
        if isinstance(expr, IntLiteral):
            return expr.value
        if isinstance(expr, CharLiteral):
            return ord(expr.value)
        if (
            isinstance(expr, UnaryExpr)
            and expr.op == "-"
            and isinstance(expr.operand, IntLiteral)
        ):
            return -expr.operand.value
        return None

    def _float_literal_value(self, expr: Expr) -> float | None:
        if isinstance(expr, FloatLiteral):
            return expr.value
        if (
            isinstance(expr, UnaryExpr)
            and expr.op == "-"
            and isinstance(expr.operand, FloatLiteral)
        ):
            return -expr.operand.value
        return None

    def _int_literal_fits(self, value: int, target: IntType) -> bool:
        if target.signed:
            low = -(1 << (target.bits - 1))
            high = (1 << (target.bits - 1)) - 1
        else:
            low = 0
            high = (1 << target.bits) - 1
        return low <= value <= high

    def _resolve_type(self, texpr: TypeExpr | None) -> VelaType:
        if texpr is None:
            return U0
        cached = self._resolved_types.get(id(texpr))
        if cached is not None:
            return cached[1]
        resolved = self._resolve_type_uncached(texpr)
        self._resolved_types[id(texpr)] = (texpr, resolved)
        return resolved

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
        previous_scope, previous_ns = self.scopes.enter(ns.scope), self._current_ns
        self._current_ns = ns
        try:
            resolved = self._resolve_type(declaration.target_type)
        finally:
            self.scopes.enter(previous_scope)
            self._current_ns = previous_ns
            del self._active_aliases[id(declaration)]
        self.aliases[f"{ns.key}::{declaration.name}"] = resolved
        symbol.type = resolved
        del self._pending_aliases[id(declaration)]
        return resolved

    @staticmethod
    def _class_reference(class_type: ClassType | TypeDeclType, source_name: str) -> PtrType_:
        return PtrType_(
            inner=class_type, source_name=source_name, implicit_class_ref=True,
        )

    @staticmethod
    def _source_type_name(texpr: TypeExpr) -> str:
        if isinstance(texpr, NamedType):
            return texpr.name
        if isinstance(texpr, PtrType) and texpr.inner is not None:
            return f"Ptr<{TypeChecker._source_type_name(texpr.inner)}>"
        raise ValueError("unsupported type spelling")

    def _resolve_type_uncached(self, texpr: TypeExpr) -> VelaType:
        if isinstance(texpr, NamedType):
            if texpr.name in PRIMITIVE_MAP:
                return PRIMITIVE_MAP[texpr.name]
            visible = self._lookup_name(texpr.name, texpr.location)
            if visible is not None:
                if visible.kind == "alias":
                    alias = (
                        self._resolve_alias(visible.declaration)
                        if id(visible.declaration) in self._pending_aliases else visible.type
                    )
                    return (
                        replace(alias, source_name=texpr.name)
                        if isinstance(alias, PtrType_) else alias
                    )
                if visible.kind == "class":
                    return self._class_reference(
                        self.class_types.get(visible.type.name, visible.type), texpr.name,
                    )
                if visible.kind == "type":
                    return self._class_reference(visible.type, texpr.name)
            raise SemanticError(
                f"unknown type '{texpr.name}'",
                texpr.location,
                span=getattr(texpr, "span", None),
                hint="use a primitive type, class name, type declaration, alias, or Ptr<T>",
            )
        if isinstance(texpr, PtrType):
            inner = self._resolve_type(texpr.inner)
            if (
                isinstance(inner, PtrType_)
                and inner.implicit_class_ref
                and isinstance(inner.inner, (ClassType, TypeDeclType))
            ):
                inner = inner.inner
            return PtrType_(inner=inner, source_name=self._source_type_name(texpr))
        raise SemanticError(
            "unknown type expression",
            getattr(texpr, "location", None),
            span=getattr(texpr, "span", None),
            hint="use a primitive type, class name, type declaration, alias, or Ptr<T>",
        )

    def _type_size(self, texpr) -> int:
        ty = self._resolve_type(texpr)
        return max(ty.size(), 1)
