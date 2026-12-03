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
