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
