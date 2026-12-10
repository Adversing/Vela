# Vela Reference Manual

This directory documents the Vela language and its implementation.

## Contents

| Document | Contents |
| --- | --- |
| [language.md](language.md) | Lexical rules, modules and the prelude, types, objects by value, `B8`, `Ptr` and `Ref`, generics, declarations, expressions, statements, classes and static members, prelude functions, and inline assembly. |
| [stdlib.md](stdlib.md) | Standard library imports, module index (`Array<T>`, `Bool`, `String`, ...), conventions, and the source-docblock reference policy. |
| [compiler-runtime.md](compiler-runtime.md) | Translation pipeline, prelude loading, monomorphization and symbol names, ABI and the by-value object convention, object layout and destruction, heap runtime, `Print` syscalls, optimizer behavior, and CPU target notes. |
| [current-cpu-contract.md](current-cpu-contract.md) | Verified external assembler contract, refactor design, and feature-parity acceptance criteria. |

## Invocation

Compile a translation unit:

```bash
python -m src.main examples/hello.vl -o examples/hello.de1
```

Run the generated program on the sibling CPU simulator:

```bash
cd ../CPU
python run.py ../Vela/examples/hello.de1
```

## Example Programs

The directory `examples/` contains small programs that exercise the documented
language features:

- `hello.vl`
- `factorial.vl`
- `polymorphism.vl`
- `linked_list.vl`
- `boxed_values.vl`
- `holder.vl`
- `generics.vl`
