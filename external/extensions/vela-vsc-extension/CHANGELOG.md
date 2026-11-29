# Changelog

## 0.1.3

- Replaced the legacy assembly serializer with the current CPU target, including
  legal symbols and current address/shift lowering. Literal hashes stay intact.
- Restricted LSP documentation to VelaDoc source blocks; the package no longer
  carries `docs/stdlib.md` as runtime data. Markdown and inline math inside
  VelaDoc remain supported.
- Bundled a compiler that generates assembly compatible with the unmodified
  external CPU project. Comment removal and shift-prefix normalization happen
  entirely in Vela's backend.
- Preserved Vela source comments, `/*@docs */`, inline ASM shift syntax, and
  the light/dark file icons.

## 0.1.2

- Added dedicated light- and dark-theme file icons for `.vl` files.
- Updated the Marketplace extension icon with the final Vela logo and an
  opaque 256×256 background for reliable rendering in VS Code and Cursor.

## 0.1.1

- Aligned `.de1` comments with Vela: `//` and `/* ... */` are supported, while
  `#` no longer starts a comment. The existing optional `#` prefix remains
  valid for shift amounts and other hash uses are highlighted as invalid in
  standalone and embedded assembly.
- Fixed generated assembly documents failing to open in Cursor after URI normalization.
- Return a protocol error for unavailable virtual documents instead of an invalid null payload.

## 0.1.0

- Initial Vela VS Code extension scaffold.
- Added packaged official `vela-lsp` integration over stdio.
- Added Vela and Vela assembly grammars, language configuration, snippets,
  commands, virtual documents, packaging script, and automated tests.
