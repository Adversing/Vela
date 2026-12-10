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

Only the prelude, `stdlib/core/prelude.vl`, is visible without an import: the
primitive types `U0`, `U8`, `I8`, `U16`, `I16`, `F16` and `B8`, `Ptr` and
`Ref`, and the functions `Init`, `Cast`, `SizeOf`, `Free`, `Print` and
`Malloc`. Every other name of the standard library, `Int`, `Bool`, `String`,
`Array`, `Matrix` and `Storeable` included, is reached with a path,
either written in place or imported:

```vl
module app {
    import stdlib::math::{InRange};
    import stdlib::types::int::{Int};

    I16 main() {
        Int boxed = 5;
        if (InRange(12, 0, 10)) {
            ret 0;
        }
        ret boxed.GetValue() + stdlib::math::Abs(-2);
    }
}
```

`import stdlib::{math};` brings only the module name (`math::Abs(-5)`);
`import stdlib::math::*;` brings all its elements. `Storeable` is the
implicit base of every class whether or not it is imported. A name of the
standard library that is used without its import is an error whose hint gives
the import to write, for example `import stdlib::types::int::{Int};`.

## Module index

| Module | Source | Purpose |
| --- | --- | --- |
| `prelude` | `stdlib/core/prelude.vl` | The primitive types, `Ptr`, `Ref` and the core functions, visible everywhere. |
| `storeable` | `stdlib/core/storeable.vl` | The root class of every object: lifecycle, size, `Pointer()` and `Reference()`. |
| `math` | `stdlib/math.vl` | Integer arithmetic, range, parity, power, greatest-common-divisor, and sign helpers. |
| `array` | `stdlib/types/array.vl` | `Array<T>`: a heap-backed, mutable sequence of `T` with fixed capacity and an active length; `Sum`, `Min` and `Max` of an `Array<I16>`. |
| `bool` | `stdlib/types/bool.vl` | `Bool`, the box class of `B8`, with logical operations. |
| `char` | `stdlib/types/char.vl` | Boxed `U8` code units with ASCII classification and conversion helpers. |
| `float` | `stdlib/types/float.vl` | Boxed `F16` arithmetic, comparison, and range operations. |
| `int` | `stdlib/types/int.vl` | Boxed `I16` arithmetic, comparison, parity, range, and GCD operations. |
| `matrix` | `stdlib/types/matrix.vl` | Heap-backed row-major `I16` matrices. |
| `string` | `stdlib/types/string.vl` | Borrowed zero-terminated byte-string views, searches, comparisons, and bounded copying. |

## Reference conventions

- Predicates return `B8`, so a predicate call is a condition as it is:
  `if (n.IsEven())`. `Bool` is an ordinary box class for code that wants a
  truth value as an object; its operations return `B8`.
- Box classes (`Int`, `Char`, `Float`, `Bool`) are copyable objects with one
  `OnAlloc` parameter, so a primitive value becomes one by autoboxing:
  `Int n = 5;`.
- `Array<T>` and `Matrix` own heap memory and declare `OnFree`, so they are
  not copyable: share them with `Ref` (`Sum(values.Reference())`,
  `a.MulWith(b.Reference())`), or keep them on the heap with `Init<Ptr<T>>`.
  They are destroyed at the end of their scope, or by `Free` on the heap.
  `Array<T>` with a `T` that is not copyable cannot be instantiated, because
  `Get` copies a `T`: use `Array<Ptr<T>>`.
- `String` is a view of a zero-terminated text that it does not own:
  `String s = "text";` and `Init<String>(buffer)` measure the length of the
  text. `Print(s)` prints the text.
- Addresses have pointer types: an API that takes or returns memory uses `Ptr`
  or `Ref`, never an `I16`.
- Ownership is explicit. Constructors and methods document whether memory is
  borrowed, allocated, transferred, or released.
- Operations that omit bounds or domain checks say so in their docblocks and
  identify the caller's preconditions.
- Integer and floating-point behavior is described using Vela's concrete
  primitive types (`I16`, `I8`, `U8`, `F16`, `B8`, and pointer types), rather
  than host-language assumptions.

For the complete reference, open the declaration in its `.vl` source file or
use hover, completion details, or signature help in the Vela extension.
