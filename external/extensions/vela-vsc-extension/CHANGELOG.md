# Changelog

## 0.1.0

- Initial Vela VS Code extension with the packaged official `vela-lsp` over stdio.
- Vela and Vela assembly grammars, language configuration, snippets, commands,
  tasks, virtual assembly documents, and light/dark file icons for `.vl` files.
- Bundled compiler that generates assembly for the current, unmodified CPU
  target, including legal symbols and address/shift lowering.
- `.de1` comments match Vela: `//` and `/* ... */`. The optional `#` prefix is
  valid for shift amounts; any other `#` is highlighted as invalid.
- Hover, completion, and signature documentation come from VelaDoc source
  blocks, with Markdown and inline math. Hover signatures and ```` ```vela ````
  code in docblocks are highlighted.
- Warnings, matching the compiler, for an ignored non-`U0` call result
  (`return value of Persona.GetNome() is ignored`) and for a statement with no
  effect.
- Functions and methods complete as call snippets with one placeholder per
  parameter; only the name is inserted when the parentheses already follow.
- Modules are namespaces: nested modules, `a::b::C` paths in types and
  expressions, and import trees (`import pkg::{geo::{Point}, shapes::*};`).
  Hover, navigation, references and rename work on every path segment and
  import element; renaming a file renames its module, and renaming a file's
  top module asks to rename the file instead.
- Visibility like the compiler: elements are private to their module unless
  tagged `[[visible]]`; prelude names need no import; circular imports are
  accepted.
- Code actions: "Mark 'X' [[visible]] in module M", `geo.Area()` to
  `geo::Area()`, automatic imports merged into existing trees, and sorting or
  removing unused imports element by element.
- Grammar scopes for path segments, import trees, tags, nested modules and the
  `OnAlloc(...) : Parent(...)` initializer; snippets for element imports,
  visible nested modules and parent initializers.
- The language model of the bundled compiler and server: objects are values held
  in variables, fields and arrays, with explicit `Ptr<T>` and `Ref<T>`; generic
  classes and functions (`class Pair<A, B>`, `T Second<T>(...)`, `Array<T>`);
  `B8` conditions and the `true`/`false` literals, with `Bool` an ordinary box
  class; `[[static]]` class members reached as `Class::member`; one call form
  with positional and named arguments.
- The prelude is the source file `stdlib/core/prelude.vl`: its primitives and
  `[[intrinsic]]` functions open read-only as `vela-stdlib:/core/prelude.vl`;
  the separate builtins document is gone.
- Warnings, matching the compiler, for duplicate, redundant and unused imports,
  each with a quick fix that removes it.
- Hover shows substituted instance members, inferred type arguments, `Self` as
  the concrete class, and a class's size and copyability; navigation, rename
  and highlight work on type parameters, prelude names (read-only) and members
  reached through instances; completion offers prelude names, type parameters,
  instance members after `.`, static members after `Class::` and parameter
  names for named arguments; signature help follows `Init<T>(` and named
  arguments; layout hints count objects held in line.
- Quick fixes from the old model to the new one: `&t` to `t.Pointer()`, `*p` to
  `p[0]`, `SizeOf(P)` to `SizeOf<P>()`, removing `Free(t)` of a local, and
  `Ref<Base>`/`Init<Ptr<P>>` for objects of the wrong class or place.
- The formatter writes `Array<P>` and `name: value` without inner spaces and
  keeps a tag list on its own line.
- Grammar scopes for type parameters and arguments, named arguments,
  `primitive`, `Self` and the prelude's names; snippets for `SizeOf<T>()`, the
  `Int` and `Array` imports, generic classes and functions, and `Init<Ptr<T>>`.
- Fix: a temporary in the right operand of `&&` or `||` is destroyed only when
  that operand is evaluated, never when it is short-circuited.
- Fix: a call on `p[i]` through a `Ptr` or a `Ref` is virtual, like `p.M()`, also
  in `{p[0], a}.M()`; assigning to `p[i]` of a class that is not copyable
  destroys the object there as its dynamic class, then copies the new one,
  vtable included.
- Fix: storing, returning or freeing the address of a temporary, as in
  `Ref<Array<I16>> r = Init<Array<I16>>(4).Reference();`, is a compile error in
  the compiler and the server alike.
- Fix: `Init<Ptr<T>>(...)` on an exhausted heap returns null without building
  anything: no write at address 0, `OnAlloc` does not run, and an object passed
  to it by value is destroyed once.
- Fix: a multi-dispatch argument of a class that is not copyable, as in
  `{a, b}.Take(Init<Res>())`, is a compile error instead of an object freed
  once per target.
- Fix: returning, or storing outside the local variables, an object that holds
  the address of a local (`h.p = x.Pointer(); ret h;`) is a compile error in
  the compiler and the server alike.
- Fix: functions whose frame is larger than 4095 bytes assemble and run.
- Fix: the address of a temporary is rejected also through `&`
  (`&MakePair().c.v`), a field reached by a `Ptr` or a `Ref`
  (`&MakePair().Pointer().c.v`) and the assignment of a temporary's nested
  field (`MakePair().c.v = 1;`).
- Fix: a folder removed while the workspace is indexed gives its importers the
  compiler's `undefined module or folder` error.
