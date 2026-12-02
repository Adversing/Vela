# Vela Standard Library

The standard library is implemented in Vela under `stdlib/`. Its authoritative
API reference lives beside each declaration in `/*@docs ... */` source
docblocks. Editors using the Vela language server display those docblocks in
hover cards, completions, and signature help.

The language server does not load documentation from external `.md` files.
A declaration without VelaDoc has no documentation body, even if a Markdown
reference describes it. Its type signature remains available. Generated getter
documentation comes from the source field's VelaDoc. Markdown and mathematics
inside docblocks retain their existing rendering support.

Keeping the reference with the implementation means that a configured or
vendored standard library carries the documentation for the exact API version
being analyzed. This page describes how to import the bundled modules and where
to find each API; it does not duplicate method prototypes.

## Importing modules

`Bool`, `true`, `false`, `Int`, `Char`, `Float`, `String`, `Array`, `Matrix`,
`NULL` and `Storeable` form the prelude: every module can use them without an
import, and their modules are loaded only when used. Other modules are reached
with a path, either written in place or imported:

```vl
module app {
    import stdlib::math::{InRange};

    I16 main() {
        Bool inside = InRange(12, 0, 10);
        I16 result = inside.ToInt() + stdlib::math::Abs(-2);
        ret result;
    }
}
```

`import stdlib::{math};` brings only the module name (`math::Abs(-5)`);
`import stdlib::math::*;` brings all its elements. `Storeable` is also the
implicit base of every class.

## Module index

| Module | Source | Purpose |
| --- | --- | --- |
| `math` | `stdlib/math.vl` | Integer arithmetic, range, parity, power, greatest-common-divisor, and sign helpers. |
| `storeable` | `stdlib/core/storeable.vl` | Default object lifecycle and low-level object-reference inspection. |
| `array` | `stdlib/types/array.vl` | Heap-backed, mutable `I16` sequences with fixed capacity and an active length. |
| `bool` | `stdlib/types/bool.vl` | Canonical static `true`/`false` objects, boxed `I8` truth values, and logical operations. |
| `char` | `stdlib/types/char.vl` | Boxed `U8` code units with ASCII classification and conversion helpers. |
| `float` | `stdlib/types/float.vl` | Boxed `F16` arithmetic, comparison, and range operations. |
| `int` | `stdlib/types/int.vl` | Boxed `I16` arithmetic, comparison, parity, range, and GCD operations. |
| `matrix` | `stdlib/types/matrix.vl` | Heap-backed row-major `I16` matrices. |
| `null` | `stdlib/types/null.vl` | The generic pointer alias `NULL`; the `null` literal remains built into Vela. |
| `string` | `stdlib/types/string.vl` | Borrowed byte-string views, searches, comparisons, and bounded copying. |

## Reference conventions

- Predicate-like APIs return the shared static `true` or `false` object. Results
  live for the program lifetime without allocation or cleanup. Direct predicate
  calls in conditions do not leak.
- Logical combinators borrow their `Bool` operands and return shared static
  results. `Bool.GetValue() -> I8` remains the explicit payload boundary.
- Canonical truth objects are read-only; writes through aliases trap. `Free` is
  a safe no-op for static storage, including aliases and interior addresses, and
  skips destructor hooks. An explicit `Init<Bool>(val: ...)` creates an
  independent mutable heap object that its owner must free; outside
  `bool.vl` the compiler warns about it, so programs use `true`/`false`. Nonzero payloads
  remain truthy; `Bool.Equals` and `Bool.Xor` compare raw payloads.
- Ownership is explicit. Constructors and methods document whether memory is
  borrowed, allocated, transferred, or released.
- Operations that omit bounds or domain checks say so in their docblocks and
  identify the caller's preconditions.
- Integer and floating-point behavior is described using Vela's concrete
  primitive types (`I16`, `I8`, `U8`, `F16`, and pointer types), rather than
  host-language assumptions.

For the complete reference, open the declaration in its `.vl` source file or
use hover, completion details, or signature help in the Vela extension.
