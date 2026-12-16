# Vela Language Reference

This document describes the syntax and semantics accepted by the Vela
compiler. 

## 1. Translation Units

### Syntax

```text
program:
    module-declaration+

module-declaration:
    module module-name { module-item* }

module-name:
    identifier
    null

module-item:
    import-declaration
    module-declaration
    alias-declaration
    variable-declaration
    function-definition
    class-declaration
    type-declaration
```

### Constraints

Two top-level modules in the same source file shall not have the same module
name. A source file shall begin with a `module` declaration. Modules may be
nested (section 3). Declarations whose names begin with `__` are reserved.

Every class, `type`, function, global and method is identified by its full
path (`app::geo::Point`, `app::geo::Point.Scale`), so equal names in
different modules, a function `P_M` next to a method `P.M`, or a function
named `space` never collide; the emitted CPU labels are numbered by the
compiler and never spell source names.

### Semantics

The entry point is the function `main` declared directly in a top-level module
of the source file being compiled; exactly one shall exist. Missing `main` is a
semantic error. A `main` in a nested or imported module is an ordinary
function.

### Example

```vl
module hello {
    U0 main() {
        Print(42);
        ret;
    }
}
```

## 2. Lexical Elements

### Comments

```vl
// A line comment runs to the end of this line.

/* A block comment may appear inline. */

/* A block comment may also
   span multiple lines. */
```

In Vela source files (`.vl`), a `//` comment runs to the
next line ending or end of file. A `/* ... */` comment may span line endings.
Block comments do not nest: the first `*/` after an opening `/*` closes the
comment, even if another `/*` occurs in its payload. Reaching end of file before
that closing delimiter is a lexical error reported at the opening delimiter.

Comments are lexical trivia and do not affect the program syntax. Comment-like
text inside string and character literals is literal data, and `/` and `/=`
remain operators when they do not begin a comment. The character `#` has no
comment meaning in `.vl`. Outside comments and literals, it is valid only as
an optional shift-amount prefix inside inline `ASM` (for example
`LSL R0, R1, #5` or `ADD R0, R1, R2 LSL #V3`). Other uses, including
`MOV R0, #5`, are lexical errors.

Vela's assembly editor recognizes the same slash comment delimiters in `.de1`
files. The external CPU assembler is maintained separately and accepts `#`
comments. Vela emits slash-comment-free `.de1` and normalizes supported shift
amounts to native `V<decimal>` operands. Hash characters inside literals remain
literal hashes. These output rules preserve shift values and string bytes.

#### Documentation Blocks

A block whose opening delimiter is exactly `/*@docs` carries source
documentation:

```vl
/*@docs
# Add two values

Returns **the sum** $a + b$.
*/
I16 add(I16 a, I16 b) {
    ret a + b;
}
```

A documentation block attaches only to the immediately following documentable
declaration when the gap after `*/` contains whitespace alone. An intervening
ordinary comment, documentation block, or other token breaks that association.
Documentable declarations include functions, class methods, `OnAlloc` and
`OnFree` lifecycle methods, skeleton methods, and other declarations exposed as
documented symbols by tooling. Ordinary `/* ... */` blocks never become source
documentation.

The documentation payload uses Markdown. Tooling normalizes line endings to
`\n`, trims surrounding blank space, removes common indentation, and preserves
Markdown markers. Inline LaTeX may be written between single dollar delimiters,
as in `$a + b$`; escaped delimiters and dollar signs inside Markdown code spans
are not math delimiters. Malformed math remains readable source text rather than
causing a language or compilation error. The compiler accepts documentation
blocks as ordinary trivia with no runtime meaning; documentation-aware tooling
is responsible for association and presentation.

### Identifiers

Identifiers begin with a letter or `_` and continue with letters, digits, or
`_`. Keywords are reserved. The name `this` is reserved and invalid; use
`self` for the current object inside class methods. `Self` is a reserved type
name (section 12): no declaration may be named `Self`. `null` is always the
literal: it is not a name, a path segment or a type. The type of a generic
pointer is written `Ptr<U0>`.

### Keywords

```text
alias class else for if import module OnAlloc OnFree primitive ret skeleton type while ASM
true false null
```

`true`, `false` and `null` are literals: they cannot name a declaration.

### Prelude Names

```text
U0 U8 I8 U16 I16 F16 B8 Ptr Ref Init Cast SizeOf Free Malloc Print
```

These are ordinary identifiers declared by the prelude module
`stdlib::core::prelude` (section 3): every module sees them without an
import. A declaration or an import with the same name shadows a prelude name
in its lexical scope, and the full path still reaches it. In a module that
declares `class Print {}`, `Print(1)` is an error ("'Print' is a class, not a
function") while `stdlib::core::prelude::Print(1)` calls the prelude
function.

### Literals

| Form | Type | Notes |
| --- | --- | --- |
| `42`, `1_000` | integer | Decimal with optional single `_` digit separators. |
| `0xFF`, `0x_CA` | integer | Hexadecimal; a single `_` may appear after the prefix or between digits. |
| `0b1010`, `0b_1010` | integer | Binary; a single `_` may appear after the prefix or between digits. |
| `3.14`, `1.`, `1.e2`, `1.0e-2` | `F16` | Binary16 value in the backend; digits may use single `_` separators. |
| `'A'`, `'\n'` | `U8` | Character code shall fit in 0..255. |
| `"text"` | `Ptr<U8>` | Emitted as zero-terminated data; raw newlines are not allowed, use `\n`. |
| `true`, `false` | `B8` | The truth values `1` and `0` (section 5). |
| `null` | `Ptr<U0>` | Assignable to any `Ptr` type; never to an object or a `Ref`. |

Integer literals shall fit in the 16-bit range accepted by the compiler.
Negative integer literals are parsed as unary `-` applied to a positive
integer literal.

## 3. Modules, Paths and Imports

### Syntax

```text
qualified-name:
    identifier (:: identifier)*

import-declaration:
    import import-tree ;

import-tree:
    path
    path :: *
    path :: { import-list }

import-list:
    import-item (, import-item)* ,?

import-item:
    import-tree
    *

path:
    identifier (:: identifier)*
```

`pkg::{*}` and `pkg::*` are equivalent.

### Modules as Namespaces

A module is a namespace. It contains imports, nested modules, classes, `type`
declarations, aliases, functions and global variables. A module is neither a
value nor a type and cannot be instantiated. Classes contain no modules and no
classes.

`::` reaches into modules; `.` reaches fields and methods of objects. A
qualified name `a::b::Name` may appear wherever a name may appear: calls
(`geo::Area()`), globals (`geo::count`), types (`geo::Point p`,
`Ptr<geo::Point>`, `alias P <- geo::Point;`, a class parent
`class C : geo::Base`), `Init<geo::Point>`, `Cast<geo::Point>` and
`SizeOf<geo::Point>()`. `geo.Area()` is an error that suggests `geo::Area()`.

After a class, `::` reaches its static members and those of its ancestors
(section 12): `Counter::GetInstance()`, `geo::Point::Origin()`,
`Counter::created`, `Array<I16>::Empty()`. An instance member reached with
`::` is an error: `Point::x` gives
`'x' is an instance field of Point; use an object, as in c.x`, and an instance
method gives the analogous message.

Within one module, a nested module shall not have the name of a class, `type`,
alias, function or global of that module. Declarations with the same name in
different modules are distinct.

### Name Lookup

A name without prefix is looked up from the innermost scope outwards: locals
and parameters, the fields of the current class, the current module, the
modules enclosing it from the nearest to the farthest, and finally the prelude.
A name found at one level hides the same name at outer levels, so a nested
module uses, without prefix, what the modules around it declare or import.

The first segment of a path is looked up, in order: with the lookup above;
among the top-level modules of the same source file; among the folders and
files of the project roots and of the standard library. The following segments
descend into folders, then into the file, then into nested modules, down to
the element:

```text
pkg::sub::mod::Name -> <root>/pkg/sub/mod.vl, module mod, element Name
```

A path that starts at a root works without an import, for example
`stdlib::math::Abs(-5)`. A file reached by a path shall declare exactly one
top-level module, named like the file; otherwise the program is rejected.

### Imports

- A path that ends on a module brings the module's name into scope:
  `import pkg::{geo};` lets you write `geo::Area()`.
- A path that ends on an element (function, global, class, `type`, alias)
  brings that element into scope without prefix: `import pkg::geo::{Area};`
  lets you write `Area()`.
- `path::*` brings every element of the module `path` that the importing
  module may access (see Visibility) into scope; when `path` is a folder, it
  brings the modules of its files.

Imports are allowed in every module, nested ones included. An import applies
to the module that declares it and, through name lookup, to the modules nested
inside it.

Within one module, its declarations and its explicit imports take precedence
over the names brought by its `*` imports. Two explicit imports of different
elements with the same name, or an explicit import with the name of a
declaration of the module, are errors reported on the import. Two `*` imports
that bring the same name are an error only when that name is used without
prefix and the lookup reaches that module.

Imports may form any cycle: between files, between the modules of one file and
through nested modules, with paths, elements or `*`. Two modules may import each
other, use each other's classes as field, parameter and return types, call each
other's functions, and extend each other's classes. A program is rejected only
for a cycle between declarations: an alias that names itself through other
aliases, or a class or `type` that is its own ancestor. The error names the
declarations of the cycle and does not depend on the order of the imports or on
the module from which the cycle is reached.

Two different elements imported under the same name are an error, for example
`'Area' is imported from two different modules: pkg::geo and pkg::other`.

### Import Warnings

The compiler and the language server report the same warnings, with the same
text and on the same line:

| Case | Warning |
| --- | --- |
| the same element bound twice in one module (`{Abs, Abs}`, a repeated import, a module imported twice) | `duplicate import of 'Abs' (already imported at line 3)` |
| a prelude name imported explicitly | `redundant import of 'Ptr': it is in the prelude` |
| an imported element never used | `unused import 'Abs'` |
| a `*` that brings no used name, including when every used name is already imported explicitly or declared | `unused import 'stdlib::math::*'` |

A `*` that brings at least one used name is not reported. The standard
library, the examples and the code blocks of this document compile without
warnings.

### Visibility

Every declaration is private to the module that declares it: fields, methods,
functions, globals, classes, `type` declarations, aliases and nested modules.
The module is the `module name { ... }` declaration, not the file. A private
declaration is accessible in its module and in every module nested in it, at
any depth: a nested module sees the private declarations of the modules around
it, and a module does not see those of the modules nested in it. Within a
module, the private fields and methods of every class of that module are
accessible.

The tag `[[visible]]` makes a declaration accessible from every module, both
through an import and through a path. Top-level modules, of an imported file
or of the entry file, are always accessible; a nested module is private
unless it is tagged `[[visible]]`. A private element cannot be imported, is
not brought by `*`, and cannot be reached with a path from a module that
cannot access it:

```text
error: 'lib::hidden' is private to module 'pkg::lib'
help: mark it [[visible]] in module pkg::lib
```

Members follow these rules:

- a field tagged `[[visible]]` without `get` or `set` can be read and written
  from every module; with `get`/`set`, `[[visible]]` applies to the generated
  accessors, and the field itself stays private (see Tags, §14);
- a method tagged `[[visible]]` can be called from every module; so can a
  method that implements a skeleton of a visible `type`, or that overrides a
  public method of an ancestor, even without the tag;
- the skeleton methods of a `type` have the visibility of the `type`;
- `OnAlloc` and `OnFree` follow the visibility of their class, and
  `Init<T>` from another module requires `T` to be visible;
- a subclass in another module does not see the private fields and methods of
  its ancestors, neither with `self.` nor by bare name, and it shall not
  declare a method with the name of an ancestor's private method it cannot
  see, which would otherwise take over that method's vtable slot.

A public signature may use private types of its module: the caller can pass
and receive such values, but cannot name the private types (see Alias
Declarations).

```vl
module app {
    module shapes {
        [[visible]] class Square {
            I16 side;                  // private to app::shapes
            [[visible, get]] I16 area; // GetArea() is public, area is not
            OnAlloc(I16 s) { side = s; area = s * s; }
            [[visible]] I16 Side() { ret side; }
        }
    }

    I16 main() {
        shapes::Square s = Init<shapes::Square>(s: 3);
        ret s.Side() + s.GetArea();
    }
}
```

`main` reaches `shapes` because the nested module is declared in `app`, and
`Square`, `Side` and `GetArea` because they are visible.

### Prelude

The prelude is one source module, `stdlib/core/prelude.vl`
(`stdlib::core::prelude`). Its `[[visible]]` names are available in every
module without import and without prefix. It contains only:

- the primitive types `U0 U8 I8 U16 I16 F16 B8`;
- `Ptr<T>` and `Ref<T : Storeable>` (section 10);
- the functions `Init`, `Cast`, `SizeOf`, `Free`, `Malloc` and `Print`
  (section 11).

Everything else needs an import: `Int`, `Char`, `Float`, `String`, `Array`,
`Matrix`, `Bool`, `Storeable` and the rest of the standard library.
Without the import such a name is an unknown type, and the error suggests the
import, as in `import stdlib::types::int::{Int};`.

The prelude is always loaded, and only the functions a program calls generate
code. A declaration or an import with the same name shadows a prelude name
(section 2).

Two declaration forms are reserved to the prelude:

```text
[[visible]] primitive I16;
[[visible]] primitive Ptr<T>;
[[intrinsic, visible]] I16 SizeOf<T>();
```

- `primitive Name<parameters>?;` declares a type whose representation the
  compiler provides. Elsewhere it is an error:
  `primitive declarations are reserved to stdlib::core::prelude`.
- `[[intrinsic]]` on a function without a body (`;` instead of the block)
  declares a function the compiler implements. A function without a body and
  without `[[intrinsic]]` is an error: `function 'F' has no body`.

The compiler binds the representation and the lowering of each declaration
through its full key, such as `stdlib::core::prelude::I16`. A prelude that
lacks one of these declarations, or declares an unknown `primitive` or
`[[intrinsic]]`, is an error on the line of the declaration.

### Example

```vl
module app {
    import stdlib::math::{Abs, Max};

    module util {
        [[visible]] I16 Twice(I16 value) { ret Max(value, 0) * 2; }
    }

    I16 main() {
        ret util::Twice(Abs(-5)) + stdlib::math::Min(1, 2);
    }
}
```

An import tree can group several paths:

```text
import pkg::{
    geo::{Area, Point},
    other,
    shapes::round::{Circle, Ellipse},
};
```

## 4. Types

### Syntax

```text
type-name:
    qualified-name type-arguments?
    Self

type-arguments:
    < type-name (, type-name)* >
```

`U0`, `U8`, `I8`, `U16`, `I16`, `F16`, `B8`, `Ptr` and `Ref` are names of the
prelude (section 3), not keywords. Nested arguments close with adjacent
brackets: `Array<Ptr<I16>>` and `Ptr<Ptr<Array<P>>>` read as expected.

### Primitive Types

| Type | Meaning | Size |
| --- | --- | --- |
| `U0` | no value | 0 bytes |
| `U8` | unsigned 8-bit integer | 1 byte |
| `I8` | signed 8-bit integer | 1 byte |
| `U16` | unsigned 16-bit integer | 2 bytes |
| `I16` | signed 16-bit integer | 2 bytes |
| `F16` | binary16 floating point | 2 bytes |
| `B8` | truth value, `0` or `1` (section 5) | 1 byte |
| `Ptr<T>` | address of `T` values; indexable; may be `null` | 2 bytes |
| `Ref<T>` | reference to an object of `T`; never `null` | 2 bytes |

`U0` shall only appear as a function return type or inside a pointer type such
as `Ptr<U0>`, the generic pointer. It shall not be the type of a variable,
parameter, or field.

### Objects by Value

A variable of a class type holds the object itself: its vtable pointer and its
fields. A local lives in the frame, a global in static memory, and a field
inside the object that contains it, in line. `SizeOf<Point>()` is the size of
the object, vtable included; `GetSize()` reads the same size from the vtable.

- A class that contains itself by value, directly or through other classes,
  is an error: `class Node contains itself; use Ptr<Node>`.
- A `type` has no size: it is used only as `Ref<Shape>` or `Ptr<Shape>`.
  `Shape s;`, or a field, parameter or return of type `Shape`, give
  `a type has no size; use Ref<Shape> or Ptr<Shape>`.
- `null` is a pointer value: `Point p = null;` is an error.
- A method call passes the address of the object, so `self` always refers to
  the caller's object. On a value the compiler knows the exact class and calls
  the method directly, without the vtable.

| Spelling | Meaning |
| --- | --- |
| `Point` | the object, by value |
| `Ptr<T>` | the address of `T` values, primitives or objects; indexable; may be `null` |
| `Ref<T>` | a reference to an object of class or `type` `T`; never `null` |
| `Ptr<U0>` | the generic pointer |

On a `Ptr<Point>` or a `Ref<Point>`, `.field` and `.Method()` reach the object
pointed to, like `->` in C, and a call through them is virtual. `p[i]` is the
`i`-th object, with stride `SizeOf<Point>()`. A call through `p[i]` is virtual
too: `p[0].Speak()` runs the same method as `p.Speak()`, since the object may
be of a subclass. Indexing a `Ptr<Base>` that points to `Derived` objects with
`p[i]`, `i != 0`, is undefined, as in C++.

`*` and `&` apply only to values that are not objects: primitives, `Ptr` and
`Ref` (section 10). `t.Pointer()` and `t.Reference()` give the address of an
object (section 12).

A `Ref<T>` may be a local variable, which needs an initializer
(`a Ref<P> variable needs an initializer`), a parameter or a return type. It
cannot be a field (`a field cannot have type Ref<P>; use Ptr<P>`), a global,
or a type argument, `Ptr<Ref<P>>` included
(`Ref<P> cannot be a type argument; use Ptr<P>`).

### Type Compatibility

Initialization, assignment, arguments, return statements and the `==`/`!=`
comparisons use these compatibility rules:

- identical types are compatible;
- integer widening is allowed when the target can represent every source
  value;
- `U8` can widen to `I16`;
- `U16` does not implicitly convert to `I16`;
- signed integer values do not implicitly convert to unsigned types;
- `F16` does not implicitly convert to or from integer or pointer types;
- `B8` does not implicitly convert to or from any other type;
- `Ref<Derived>` converts to `Ref<Base>` and `Ptr<Derived>` to `Ptr<Base>`
  (upcast), also to the `type` a class or an ancestor extends; this is how
  polymorphism is written;
- `Ref<T>` converts to `Ptr<T>`;
- `Ptr<U0>` converts to and from `Ptr<X>` for every `X`, objects included
  (`Ptr<P> slots = Malloc(n);`), and `Ptr<X>` and `Ref<X>` convert to
  `Ptr<U0>`;
- the `null` literal converts to every `Ptr` type;
- objects convert only between the same class: there is no slicing and no
  class conversion between values. `Base b = d;` with `d` a `Derived` is
  `cannot initialise Base from Derived: objects are copied only between the same class; use d.Reference() or d.Pointer()`;
- a value that is not an object becomes an object by autoboxing (section 10).

The downcast from `Ptr<Base>` to `Ptr<Derived>`, or from `Ref<Base>` to
`Ref<Derived>`, needs `Cast` and is not checked. A `Ptr<T>` or a `Ptr<U0>`
becomes a `Ref<T>` with `Cast` or with `p.Reference()`.

```vl
module app {
    class Base {
        I16 Who() { ret 1; }
    }

    class Derived : Base {
        I16 Who() { ret 2; }
    }

    I16 Use(Ref<Base> b) { ret b.Who(); }

    I16 main() {
        Derived d = Init<Derived>();
        Ptr<Base> p = d.Pointer();             // upcast
        Ptr<Derived> back = Cast<Ptr<Derived>>(p);
        Ptr<U0> raw = p;
        ret Use(d.Reference()) + back.Who() + Cast<Ptr<Base>>(raw).Who();
    }
}
```

### Casts

`Cast<T>(expr)` performs an explicit conversion between primitives and
pointers. Casts between `F16` and non-float types are rejected by the backend.
`Cast<I16>(b)` of a `B8` is `0` or `1`; `Cast<B8>(x)` is an error
(`cannot cast I16 to B8`) that suggests the comparison `x != 0`.

```vl
module app {
    I16 main() {
        U16 raw = 40000;
        I16 bits = Cast<I16>(raw);
        Ptr<I16> words = Cast<Ptr<I16>>(Malloc(8));
        words[0] = bits;
        I16 result = words[0];
        Free(words);
        ret result;
    }
}
```

## 5. B8 and Bool

### Semantics

`B8` is the primitive truth type. It is one byte wide and holds `0` or `1`.
`true` and `false` are its literals, and comparisons, `!`, `&&` and `||`
produce `B8` values. `&&` and `||` evaluate their right operand only when it
decides the result. `B8` has no arithmetic and converts to no other type;
`==` and `!=` compare two `B8` values.

`Bool`, from `stdlib/types/bool.vl`, is the box class of `B8`, as `Int` is the
box of `I16`. It is an ordinary copyable class with the field
`[[get, visible]] B8 value;` and the constructor `OnAlloc(B8 val)`, so a `B8`
becomes a `Bool` by autoboxing. Its methods `Not`, `IsTrue`, `IsFalse`, `And`,
`Or`, `Xor`, `Nand`, `Nor`, `Implies`, `Equals` and `ToInt` return `B8` or
`I16`. Using `B8`, `true`, `false` or a comparison needs no import; `Bool`
needs `import stdlib::types::bool::{Bool};`.

Standard-library predicates (`IsEven`, `IsEmpty`, the predicates of `Char`,
`Float`, `String`, `Array` and the others) return `B8`, so a predicate call is
a condition as it is.

### Constraints

The condition of `if`, `while` and `for` shall be a `B8`:
`condition must be B8, got I16` for an integer, with the hint `x != 0`. A
`Bool` object is not a condition either: read its value with `GetValue()`.

### Example

```vl
module app {
    import stdlib::types::bool::{Bool};
    import stdlib::types::int::{Int};

    B8 IsSmall(I16 v) { ret v < 10; }

    I16 main() {
        Int n = 0;
        B8 small = IsSmall(3) && n.IsZero();
        Bool boxed = small;
        if (boxed.GetValue() && !boxed.Not()) {
            ret 1;
        }
        ret 0;
    }
}
```

## 6. Declarations

### Alias Declarations

#### Syntax

```text
alias identifier <- type-name ;
```

#### Example

```text
alias Word <- I16;
alias Numbers <- Array<I16>;
Word count = 3;
```

Module-level aliases may refer to later type or alias declarations in the
same module. Alias cycles are errors. An alias may name an instance of a
generic class, but an alias cannot itself be generic. Imported fields and
callable signatures resolve their types in the declaring module; private
dependency names do not become visible to callers merely because a signature
uses them. A public (`[[visible]]`) signature may use private types of its
module. Diagnostics keep the spelling the source used: a value declared
`Numbers` is shown as `Numbers`.

### Variable Declarations

#### Syntax

```text
variable-declaration:
    type-name identifier ;
    type-name identifier = expression ;
```

#### Constraints

A global of a primitive type is initialized with a static value:

- an integer or character literal for integer types;
- a float literal for `F16`;
- `true` or `false` for `B8`;
- `null` for `Ptr` types, the only initializer a `Ptr` global accepts.

A global of a class type is an object. It is initialized with
`Init<Type>(...)` and static arguments (literals, string literals, `null`),
or with a static value that autoboxes (section 10), as in `Int limit = 5;` or
`String url = "mongodb://db";`, which mean `Init<Type>(value)`. A string
literal is a static argument and stands for its address in the data. A global
cannot have type `Ref<T>`.

Dynamic initialization shall be performed inside a function.

`[[static]]` is not allowed on module globals, which are already static
(`tag 'static' is not allowed on global 'value'`); it marks static class
members (section 12).

#### Semantics

Local variables without an initializer start at zero; an object local starts
in its zero state (section 12). A local variable shall not duplicate another
name in the same scope.

The object globals are built at startup, before `main`, with their
constructors: the globals of a module imported by another first, and those of
one module in declaration order. They are writable and are never destroyed.

#### Example

```vl
module globals {
    import stdlib::types::int::{Int};

    I16 counter = 0;
    U8 letter = 'A';
    B8 ready = true;
    Ptr<I16> ptr = null;
    Int limit = 5;

    I16 main() { ret limit.GetValue() + counter; }
}
```

## 7. Functions

### Syntax

```text
function-definition:
    type-name identifier generic-parameters? ( parameter-list? ) block

generic-parameters:
    < generic-parameter (, generic-parameter)* >

generic-parameter:
    identifier
    identifier : qualified-name

parameter-list:
    parameter (, parameter)*

parameter:
    type-name identifier

call:
    qualified-name type-arguments? ( argument-list? )

argument-list:
    argument (, argument)*

argument:
    expression
    identifier : expression
```

### Constraints

Parameter names shall be unique within one function. Parameters shall not have
type `U0`.

A non-`U0` function shall return a compatible value on all paths recognized by
the checker. A `while (true)` loop that leaves only through `ret` counts as a
return; any other condition does not.

### Arguments

One rule covers every call: functions, methods, the multi-dispatch call
`{a, b}.M(...)`, `Init`, the parent initializer `: Base(...)` and the prelude
functions. The arguments are all positional, all named (`name: expression`),
or positional followed by named ones. Every parameter receives exactly one
argument: there are no default values. The arguments are evaluated in source
order, not in parameter order.

| Case | Error |
| --- | --- |
| a positional argument after a named one | `positional argument after a named argument` |
| a parameter given twice | `parameter 'a' of F is given more than once` |
| a name no parameter has | `F has no parameter named 'c'` |
| a missing argument | `Init<Point> expects 2 arguments, got 1 (missing 'y0')` |

```vl
module app {
    I16 Diff(I16 a, I16 b) { ret a - b; }

    I16 main() {
        ret Diff(b: 1, a: 9) * 10 + Diff(5, b: 3);
    }
}
```

### Generic Functions

A module function may declare type parameters, as in
`T Pick<T>(B8 first, T a, T b)`. Its body is checked once, with the parameters
opaque (section 12, Generic Classes). A call gives the type arguments
explicitly, `Pick<I16>(false, 1, 2)`, or lets the compiler infer them:

- explicit type arguments bind the first parameters, and the others are
  inferred from the arguments of the call, never from the expected result;
- an integer literal adapts to the type inferred from the other arguments, and
  is `I16` otherwise;
- when two arguments give different types and one converts implicitly to the
  other, the target wins; otherwise the call is
  `cannot infer type argument T of Pick: got I16 and P`, and the hint suggests
  writing the type arguments;
- an argument of type `Ref<P>` contributes `Ptr<P>`.

A call may name the function with a path: `util::Pick<I16>(...)`.

### Semantics

Function names are visible throughout the module after the compiler registers
top-level declarations. A function can refer to a global variable or class type
declared later in the same module.

An object parameter receives its own copy, or the moved temporary; changing it
does not change the caller's object, and the parameter is destroyed when the
function returns (section 10). `Ref<T>` and `Ptr<T>` parameters share the
caller's object.

### Example

```vl
module app {
    I16 add(I16 a, I16 b) {
        ret a + b;
    }

    T Pick<T>(B8 first, T a, T b) {
        if (first) { ret a; }
        ret b;
    }

    U0 printSum(I16 a, I16 b) {
        Print(add(a, b));
        ret;
    }

    I16 main() {
        printSum(1, 2);
        ret Pick(true, 40, 0) + Pick<I16>(false, 0, 2);
    }
}
```

## 8. Statements

### Syntax

```text
statement:
    variable-declaration
    expression ;
    assignment ;
    ret expression? ;
    if ( expression ) block else? block?
    while ( expression ) block
    for ( for-init expression ; expression ) block
    asm-block
```

`Free(p)` and `Print(v)` are calls of prelude functions (section 11), so they
are expression statements and may appear wherever a call may, for example as
the increment of a `for`.

### Expression Statements

An expression statement evaluates its expression and discards the value. The
compiler warns when that value is lost:

- a call, `Init<T>`, or `Malloc` whose type is not `U0` reports
  `return value of Persona.GetNome() is ignored` (the name is the callee's);
- an expression with no call, `Init`, `Malloc`, or `++`/`--` anywhere inside it,
  such as `x + 1;` or `x;`, reports `statement has no effect`.

```text
mario.GetNome();          // warning: the String result is discarded
String nome = mario.GetNome();
mario.Saluta();           // U0 method: no warning
```

### Return

`ret;` is valid in `U0` functions. `ret expression;` returns a value from a
non-`U0` function. `ret` of an object local or by-value parameter moves it to
the caller without copying it and without destroying it.

### Selection

The condition of `if` shall be a `B8` (section 5).

```text
if (x > 0) {
    Print(x);
} else {
    Print(0);
}
```

### Iteration

The conditions of `while` and `for` shall be `B8` values.

```text
while (i < 10) {
    i++;
}

for (I16 i = 0; i < n; i++) {
    sum += i;
}
```

Every function body and every `if`, `else`, `while`, and `for` body introduces
a lexical scope. A variable declared in one of these bodies is not visible
after the body closes. A variable declared by a `for` initializer is visible
in the loop condition, increment expression, and body, but not after the loop.
An inner scope may shadow a name from an enclosing scope.

### Destruction at the End of a Scope

An object local is destroyed when its scope ends, also on an early `ret`, in
reverse declaration order; a local moved out with `ret` is not. A by-value
parameter is destroyed when its function returns, and a temporary at the end
of its statement: `I16 n = Make().Get();` destroys the result of `Make()`
after reading it. Objects of copyable classes need no destruction and generate
no code for it (section 12).

A temporary created in the right operand of `&&` or `||`, which may not be
evaluated, is destroyed at the end of that operand, and only when the operand
was evaluated: in `if (ready && Make().Ok())`, the result of `Make()` is
destroyed after `Ok()` returns when `ready` holds, and never built otherwise.
The operand's value is a `B8`, so nothing can keep a reference to it.

### Assignment

An assignment target shall be a variable, field, dereference, or indexed
element. The supported assignment operators are:

```text
= += -= *= /=
```

Assigning to an object place (`t = ...`, `p.f = ...`, `p[i] = ...`) first
destroys the object there, then copies or moves the new one in. For a class
that is not copyable the assigned value shall be a temporary.

Through `p[i]`, where `p` is a `Ptr<C>` or a `Ref<C>`, the object there may be
of a subclass of `C`. When `C` is not copyable, it is destroyed through the
vtable, as `Free` does, so the `OnFree` of its dynamic class runs. The new
object is then copied or moved in, vtable included: after the assignment the
object has the class of the assigned value. A copyable `C` destroys nothing,
so `p[i]` can also fill `Malloc` memory, where no object lives yet (section 10).

## 9. Expressions

### Operator Precedence

From lowest to highest:

| Level | Operators |
| --- | --- |
| 1 | `||` |
| 2 | `&&` |
| 3 | `==`, `!=` |
| 4 | `<`, `>`, `<=`, `>=` |
| 5 | `+`, `-` |
| 6 | `*`, `/`, `%` |
| 7 | unary `!`, `-`, `*`, `&` |
| 8 | postfix `.`, `[]`, `++`, `--` |

### Arithmetic

Operands of `+`, `-`, `*`, `/`, and `%` shall be numeric. `%` shall only be
used with integer operands. Mixed integer and `F16` arithmetic is rejected.
`B8` has no arithmetic.

### Logical Operators

Operands of `&&`, `||`, and `!` shall be `B8` values, and so are their results.
`&&` and `||` evaluate the right operand only when it decides the result.

### Comparisons

Ordered comparisons are defined for integer values and for `F16` values. Every
comparison produces a `B8`.

`==` and `!=` follow one rule, without exceptions:

- for primitives, `B8` included, they compare the values;
- for `Ptr` and `Ref` they compare the addresses.

Between objects by value, or between an object and a primitive (`Int == I16`),
`==` is an error:
`cannot compare Pt objects with ==; use Equals, or a.Pointer() == b.Pointer() for identity`.

### Reading `<`

Inside an expression, `Name<` opens a type-argument list only when a list of
types closed by `>` and followed by `(` can be read; otherwise `<` is a
comparison, as in C#:

- `F<I16>(3)` is a generic call;
- `a < b && c > (d)` is a comparison;
- `a < b > (c)` is a generic call: this is the rule.

### Postfix Update

`x++` and `x--` require an assignable integer target. The expression evaluates
to the old value and writes back the updated value.

## 10. Pointers, References, Copy and Move

### Syntax

```text
dereference-expression:
    * expression

address-expression:
    & expression

index-expression:
    expression [ expression ]
```

### Constraints

`*` and `&` apply only to values that are not objects: primitives, `Ptr` and
`Ref`.

- The operand of `*` shall be a pointer to a concrete type. `Ptr<U0>` shall be
  cast before dereference. `*p` with `p` a `Ptr<Point>` is
  `cannot dereference a pointer to an object with *; use p.x or p[0]`.
- The operand of `&` shall be addressable: a global, a field, a dereference or
  an indexed element of a primitive or pointer type. Locals and parameters are
  not addressable. `&t` with `t` an object is
  `cannot take the address of an object with &; use t.Pointer()`.
- The object operand of `[]` shall be a pointer, and the index an integer.

### Semantics

Pointer indexing scales by the size of the pointed type: 1 byte for `U8`,
`I8` and `B8`, 2 bytes for the other primitives and the pointers, and
`SizeOf<T>()` for objects. `Ptr<U8>` indexes bytes, `Ptr<I16>` 16-bit
elements, and `Ptr<Point>` whole `Point` objects.

`x.Pointer()` and `x.Reference()` give the address of the object `x` as a
`Ptr` or a `Ref` (section 12). `p.Reference()` on a `Ptr<T>` is the safe way
from a pointer to a reference. On a primitive, `x.Pointer()` is the error
"primitive type 'I16' has no methods", which suggests `&x`.

### Copy

A class is copyable when neither it nor an ancestor declares `OnFree`, and all
its object fields are copyable. Copying an object from a place (a variable, a
field, an element) copies all its bytes, vtable included. It happens on
initialization, assignment, by-value arguments and `ret`, and only between
objects of the same class.

Copying an object that is not copyable is
`cannot copy Res: it has OnFree; share it with r.Reference() or r.Pointer()`,
with the actual variable name.

### Move

A move transfers the bytes without destroying the source and without a
logical copy. These values move:

- the result of a call or of `Init`, that is every temporary;
- `ret` of a local variable or of a by-value parameter.

An object that is not copyable can only move: `Res r = Make();`,
`Use(Init<Res>(1));` and `ret r;` are valid.

`Malloc` memory is not initialized. An object that is not copyable needs a
valid destination, so it is built on the heap with `Init<Ptr<T>>`, not by
assigning into `Malloc` memory.

### Dangling Pointers

A **local address** is a `Ptr` or `Ref` that points into the memory of a
local variable or of a by-value parameter of the current function, fields and
elements included. It comes from `&` on part of that memory, from a method of
that object that returns `Ptr<Self>` or `Ref<Self>` (such as `Pointer()` and
`Reference()`), or from another local variable that already holds a local
address, also indexed or with arithmetic. `self` is not a local address: it
points to the caller's object.

It is a compile-time error when a local address:

- is returned with `ret`:
  `returns the address of local 'x', which is destroyed when F returns`;
- is stored outside the local variables, into a global, a field or pointed
  memory: `stores the address of local 'x', which is destroyed when F returns`;
- is passed to `Free`:
  `frees the address of local 'x', which is destroyed when F returns`.

Passing a local address as an argument is allowed. The limits of this check
are listed in section 17.

A local object, or a by-value parameter, **holds a local address** when:

- a local address is assigned to one of its fields, at any depth:
  `h.p = x.Pointer();`, `w.h.p = x.Pointer();`;
- it is initialized with `Init<C>(...)` by value and an argument is a local
  address, or an object that holds one: `Holder h = Init<Holder>(x.Pointer());`;
- it is initialized or assigned from an object that holds one:
  `Holder k = h;`.

The temporary built by `Init<C>(...)` with such an argument holds one too.
Such an object, or any field of it that is an object, a `Ptr` or a `Ref`
(`ret h.p;`), is subject to the same errors as the local address it holds:
returning it is
`returns the address of local 'x', which is destroyed when F returns`, and
storing it outside the local variables is
`stores the address of local 'x', which is destroyed when F returns`.
Passing it by value as an argument is allowed.

```vl
module app {
    class Cell { I16 v; OnAlloc(I16 x) { v = x; } }
    class Holder { Ptr<Cell> p; }

    I16 Read(Holder h) { ret h.p.v; }

    I16 Use() {
        Cell x = Init<Cell>(5);
        Holder h = Init<Holder>();
        h.p = x.Pointer();
        // Allowed: the frame of Use still exists during the call.
        // In a function that returns a Holder, `ret h;` is the error
        // "returns the address of local 'x', which is destroyed when Use returns".
        ret Read(h);
    }

    I16 main() { ret Use(); }
}
```

The **address of a temporary** is the result of a method that returns
`Ptr<Self>` or `Ref<Self>`, such as `Pointer()` and `Reference()`, called on a
temporary object (the object result of a function, of a method or of
`Init<C>`) or on a field, at any depth, of one. The path from the address to
the temporary is followed whole: through a field, a `p[i]` or a `*p` reached
by a `Ptr` or a `Ref`, it continues into the address that `Ptr` or `Ref`
holds. So `MakePair().Pointer().c.Pointer()` and `&MakePair().Pointer().c.v`
are addresses of a temporary `Pair`. The temporary is destroyed at
the end of its statement, so its address is usable only within that
statement: as an argument of a call, as in `Use(Make().Pointer())`, or as the
receiver of `.field` or `.Method()`, as in `Make().Pointer().v`. With `C` the
class of the temporary (`Pair` in `MakePair().c.Pointer()`), it is a
compile-time error when the address of a temporary:

- initializes a variable, a global or a static field, or is assigned to any
  place: `stores the address of a temporary C, which is destroyed at the end of the statement`;
- is returned with `ret`:
  `returns the address of a temporary C, which is destroyed at the end of the statement`;
- is passed to `Free`:
  `frees the address of a temporary C, which is destroyed at the end of the statement`.

The hint is `bind the object to a local first, or build it on the heap with
Init<Ptr<C>>(...)`. An address taken through a receiver that is already a
pointer is not the address of a temporary: with `Ptr<Cell> Heap()`,
`Ptr<Cell> h = Heap().Pointer();` is valid.

A field of a temporary object, at any depth through its by-value fields, is
not addressable and cannot be assigned: `&Make().v` and `&MakePair().c.v` are
`address-of requires an addressable expression`, and `MakePair().c.v = 1;` is
`cannot assign to a field of a temporary object`.

### Autoboxing

A value of type `S` becomes an object of class `C` when the effective
`OnAlloc` of `C` has exactly one parameter and `S` is compatible with it. It
applies wherever an object is initialized: declarations (globals and static
fields included), assignments, by-value arguments, where the temporary moves
into the parameter, and `ret`. It does not apply to operators.

```vl
module app {
    import stdlib::types::int::{Int};

    Int Make(I16 v) { ret v; }
    I16 Read(Int n) { ret n.GetValue(); }

    I16 main() {
        Int a = 5;
        Int b = a;      // a copy: b is independent of a
        b = 6;
        Int m = Make(7);
        ret a.GetValue() * 1000 + b.GetValue() * 100 + m.GetValue() * 10 + Read(8);
    }
}
```

A primitive has no methods. `n.Abs()` on an `I16` is
"primitive type 'I16' has no methods", which suggests the box class with its
full path, `use stdlib::types::int::Int`; for `B8` the box class is
`stdlib::types::bool::Bool`.

### Example

```vl
module app {
    I16 global = 7;

    I16 main() {
        Ptr<I16> p = &global;
        p[0] = p[0] + 1;
        ret *p;
    }
}
```

## 11. Prelude Functions

The prelude declares the functions every module sees:

```text
[[intrinsic, visible]] T Init<T : Storeable>(...);
[[intrinsic, visible]] T Cast<T, S>(S value);
[[intrinsic, visible]] I16 SizeOf<T>();
[[intrinsic, visible]] U0 Free<T>(Ptr<T> pointer);
[[intrinsic, visible]] U0 Print<T>(T value);
[[visible]] Ptr<U0> Malloc(I16 size) { /* ASM: BL __malloc */ }
```

They are ordinary calls: the arguments follow section 7, and `Free` and
`Print` are `U0` expressions.

### Init

`Init<T>(...)` builds an object. `...`, allowed only in an `[[intrinsic]]`
declaration, stands for the parameters of the effective `OnAlloc` of the
class (section 12).

- `Init<Point>(...)` builds an object by value. In
  `Point p = Init<Point>(...)` the object is built directly in `p`; elsewhere
  it is a temporary.
- `Init<Ptr<Point>>(...)` allocates the object on the heap, builds it and
  returns a `Ptr<Point>`. When the heap is exhausted it returns null: the
  object is not built and `OnAlloc` does not run. The arguments are still
  evaluated, and a by-value object argument that `OnAlloc` would have owned
  is destroyed once, as if `OnAlloc` had run.
- Any other type argument is
  `Init creates objects of a class; 'I16' is not a class`, with the actual
  type: `Init<I16>`, `Init<Ptr<I16>>`, `Init<Shape>` and `Init<Ref<P>>` are
  errors.

`Init` writes the vtable of the object and of the objects it contains, sets
every field to zero, evaluates the arguments, and then runs the `OnAlloc`
chain of `T`.

```vl
module app {
    class Point {
        I16 x;
        I16 y;
        OnAlloc(I16 x0, I16 y0) { x = x0; y = y0; }
    }

    I16 main() {
        Point p = Init<Point>(3, y0: 4);
        Ptr<Point> h = Init<Ptr<Point>>(y0: 1, x0: 2);
        I16 r = p.x * 10 + h.x;
        Free(h);
        ret r;
    }
}
```

### Cast

`Cast<T>(x)` converts `x` to `T`; the source type is inferred from the
argument. It converts between primitives and pointers (section 4), and
between `Ptr` and `Ref` of related classes. It does not apply between object
values.

### SizeOf

`SizeOf<T>()` returns the size of `T` in bytes as an `I16`; for a class it is
the object size, vtable included. The former spelling is an error:
`SizeOf takes no arguments; write SizeOf<P>()`.

### Free

`Free(p)` accepts only pointers. When `p` points to a class or a `type`, it
destroys the object through its vtable, so the dynamic class decides which
destruction runs, and then releases the memory; otherwise it only releases
it. `Free<U0>(p)` always releases without destroying: it frees `Malloc`
blocks that hold copyable objects. `Free(null)` has no effect. `Free` of an
object value is
`Free releases heap memory through a pointer; 't' is destroyed at the end of its scope`.

### Malloc

`Malloc` is an ordinary Vela function whose body calls the runtime allocator
`__malloc` in inline assembly. It returns uninitialized memory: its bytes keep
whatever the heap block held before. A size that does not fit the heap,
including a negative one, returns `null`.

### Print

`Print(x)` records a value for whoever runs the program:

- a primitive, `Ptr` or `Ref` value is recorded as its 16-bit representation
  with syscall 1: `0` or `1` for a `B8`, the address for a pointer;
- a `String` records its text with syscall 2, whose parameter is the address
  of the zero-terminated text; so does a string literal, `Print("Vela")`, which
  is the address of its text.

Any object that converts itself to text prints through that method:
`Print(p.Describe())` with `Describe` returning a `String`. Printing any other
object is
`Print cannot print a P object; pass a String, for example from a method that returns one`,
even when its class has methods that return a `String`: the compiler never
chooses a conversion by itself. Printing a `U0` expression is a type error.

## 12. Classes

### Syntax

```text
class-declaration:
    class identifier generic-parameters? class-parent? { class-member* }

class-parent:
    : qualified-name type-arguments?

class-member:
    field-declaration
    method-definition
    OnAlloc ( parameter-list? ) parent-initializer? block
    OnFree block
    OnFree ( ) block

parent-initializer:
    : qualified-name type-arguments? ( argument-list? )
```

### Constraints

Class field names shall be unique across inherited and local fields. Method
names shall be unique within a class. An override shall keep the same return
type and parameter types as the inherited method; a method whose return type
contains `Self` is overridden, or implements a skeleton, only with the same
return type.

A class shall not explicitly extend `Storeable`. `Storeable` is the root of
every class: a class without a parent class, including a class whose parent is
a `type`, has `Storeable` as its parent class and inherits its methods.

The root is the entity `stdlib::core::storeable::Storeable`, not the name. A
module may declare its own `Storeable` (class, `type`, alias, function, global
or nested module), which hides an imported name in its scope like any other
declaration. The root of every class, that `Storeable` included, stays
`stdlib::core::storeable::Storeable`; where the local `Storeable` is a class,
`class X : Storeable` extends it.

### Semantics

A variable of a class type holds the object (section 4). Inside methods and
`OnAlloc` or `OnFree`, field names may be used directly. Methods are called
through an object: `self.Get()` or `p.Get()`. Class fields, method
parameters, and local variables cannot be named `self`.

A `Ptr` or a `Ref` to a class may point to an object of that class or of any
descendant (section 4). A method call through it runs the method of the
object's own class, found through its vtable. A call on a value knows the
exact class and is direct.

#### `self` and `Self`

`self` has type `Ref<Self>`: a reference to the caller's object.
`Ref<Self>` converts implicitly to a `Ref` of the containing class and of its
ancestors.

`Self` may appear only in the return type of a method or of a `skeleton`, also
nested (`Ptr<Self>`, `Ref<Self>`); elsewhere it is
`Self can only appear in the return type of a method`. In a call `x.M()`,
`Self` is the static class of the object reached: for `t`, for `p` of type
`Ptr<Type>` or for `r` of type `Ref<Type>`, it is `Type`. `Storeable`
declares the two methods every object has:

```text
[[visible]] Ptr<Self> Pointer() { ret self; }
[[visible]] Ref<Self> Reference() { ret self; }
```

#### Zero State

An object local without an initializer, and the object fields of a newly
built object, start in the zero state: every field is zero and the vtables
are written, those of the contained objects included. An `OnFree` shall accept
the zero state; those of the standard library do, as `Free(null)` does
nothing.

#### Construction

The effective `OnAlloc` of a class is the one it declares; a class without
`OnAlloc` uses the effective `OnAlloc` of its parent class, up to the root
`Storeable`, whose `OnAlloc() {}` does nothing. `Init<T>(...)` and autoboxing
check their arguments against the effective `OnAlloc` of `T`.

Before the body of an `OnAlloc` runs, the effective `OnAlloc` of the parent
class runs, recursively, so constructors execute from the root to the most
derived class. A `type` parent has no `OnAlloc` and does not take part in the
chain. When the parent's effective `OnAlloc` has parameters, the child passes
them with a parent initializer between its parameter list and its body. The
initializer arguments follow the rules of section 7, may use the child's
parameters, and are evaluated before the parent's `OnAlloc` runs:

```text
class Base {
    I16 a;
    OnAlloc(I16 v) { a = v; }
}

class Derived : Base {
    I16 b;
    OnAlloc(I16 v, I16 w) : Base(v * 2) {
        b = w;
    }
}
```

`Init<Derived>(3, w: 1)` produces `a == 6` and `b == 1`.

The initializer shall name the direct parent class. It is required when the
parent's effective `OnAlloc` has parameters, optional (`: Base()`) when it has
none, and an error in a class without an explicit parent or whose parent is a
`type`.

#### Destruction

`OnFree` is the destructor. The compiler generates, for every class, a
destruction routine and stores it in the class's vtable: the `OnFree` chain
and the object fields. At each level of the chain, after its `OnFree`, the
object fields of that level are destroyed in reverse declaration order, then
the parent follows: the C++ order, container, field, parent. A class without
`OnFree` uses the chain of its parent; the parent's step runs on every exit
path, including an early `ret;`. There is no syntax to call it by hand.

Who destroys an object: the end of its scope for a local, the end of the call
for a by-value parameter, the end of the statement for a temporary
(section 8), its container for a field, and `Free` for a heap object, which
destroys the dynamic class through the vtable. Objects of copyable classes need
no destruction and generate no destruction calls. Object globals and static
fields are never destroyed.

#### Static Members

`[[static]]` is allowed only on the fields and methods of a class; elsewhere
the tag table reports it (section 14). It combines with the other tags, as in
`[[visible, static]]`.

- A **static field** is unique for the class, and for each instance of a
  generic class. It lives in static memory, outside the object layout: it does
  not count in `SizeOf`, is not copied and is not destroyed, so a class may
  have a static field of its own type. It accepts the initializers of a module
  global and is built at startup with the globals. Inside the class it is used
  by name; outside, with the path `Counter::created`.
- A **static method** has no receiver and is not virtual: it takes no vtable
  slot. It is called with the path `Counter::GetInstance()`, and by name inside
  the class. In a static method `self` is
  `'self' is not available in a static method`, and so is an instance field or
  method named without an object. `Self` is not allowed in static members.
- After `Class::`, the static members of the class and of its ancestors are
  found. A static member reached with `.` from an object is
  `GetInstance is static; call it as Counter::GetInstance()`.
- A static member is not overridden and does not implement a skeleton; a
  derived class that declares a member with the name of an ancestor's static
  member is an error. The address of a static field is not a local address
  (section 10).

```vl
module app {
    class Counter {
        I16 value;
        [[static]] I16 created = 0;
        [[static]] Counter instance = Init<Counter>();

        OnAlloc() { created++; }

        [[visible, static]] Ref<Counter> GetInstance() { ret instance.Reference(); }
        [[visible]] I16 Next() { value++; ret value; }
    }

    I16 main() {
        I16 a = Counter::GetInstance().Next();
        I16 b = Counter::GetInstance().Next();
        ret Counter::created * 100 + b * 10 + a;
    }
}
```

#### Generic Classes

A class may declare type parameters, `class Pair<A, B>`, each optionally with
a bound, `class Shelf<T : Shape>`, where the bound is a class or a `type`.
Its body, like that of a generic function, is checked once, with the type
parameters opaque, as in C# and Rust.

- On a value of an unbounded `T` the body may declare, assign, pass and return
  it, compare two `T` values with `==` and `!=`, use `Ptr<T>` and `[]`, and
  use `SizeOf<T>()`, `Cast` and `Print`. A member access is
  `T has no members; add a bound such as <T : Shape>`.
- A bound `T : B` is satisfied by a class that derives from `B` (or `B`
  itself if it is a class) and by `Ptr<X>` with `X` deriving from or equal to
  `B`. In the body `.` reaches the members of `B` in both cases, virtually for
  pointers: `Shelf<Square>` holds objects, `Shelf<Ptr<Shape>>` pointers to
  different shapes.
- `Init<T>` on a type parameter is
  `Init needs a concrete class; 'T' is a type parameter`.
- A type argument may be any type except `U0` (allowed only as `Ptr<U0>`),
  `Ref<...>`, and the name of a `type`, which is written `Ptr<Shape>`. A
  wrong number of arguments is `Holder expects 1 type argument, got 2`.
- Copying a `T` is allowed in the body. Instantiating with a `T` that is not
  copyable, when the generic code copies it, is an error:
  `Array<Res> cannot be instantiated: Array.Get copies a T and Res is not copyable; use Array<Ptr<Res>>`.
- `Ref<T>` is allowed in the body for any `T`. An instance whose `T` is not a
  class or a `type` is an error, because `Ref` refers only to objects:
  `Box<I16> cannot be instantiated: 'I16' does not satisfy the bound Storeable of T in Ref`.
  Use `Ptr<T>` where `T` may be a primitive, as `Array<T>.At` does.

Some errors exist only at instantiation, and are reported where the type is
instantiated, naming the instance: an unsatisfied bound
(`'I16' does not satisfy the bound Shape of T in Holder`), a `Ref` or `type`
argument, a `Ref<T>` whose `T` is not an object, a `T` that is not copyable,
the `Cast` rule between `F16` and non-float types, the ASM binding and the
`Print` of an object, and the depth.
Every other error shows in the generic body.

Every distinct instance (`Array<I16>`, `Array<P>`) gets its own class, with
its own layout, vtable and methods, and its own functions. Instances are shared
by key across modules, and only those reachable from `main` are emitted. The
key uses full paths, `stdlib::types::array::Array<app::P>`; messages and the
editor show `Array<P>`. Instances are invariant: `Ptr<Array<Derived>>` does
not convert to `Ptr<Array<Base>>`. A generic class may extend a class, a
`type` or an instance (`class Stack<T> : Array<T>`), and a plain class may
extend an instance (`class Numbers : Array<I16>`). A chain of nested
instantiations deeper than 32 levels is
`generic instantiation nested more than 32 levels: ...`, with the chain.

```vl
module app {
    class Pair<A, B> {
        A left;
        B right;
        OnAlloc(A l, B r) { left = l; right = r; }
        B Right() { ret right; }
    }

    I16 main() {
        Pair<U8, I16> pair = Init<Pair<U8, I16>>(3, 40);
        ret Cast<I16>(pair.left) + pair.Right() - 1;
    }
}
```

### Example

```vl
module app {
    class Counter {
        [[get, set]] I16 value;

        OnAlloc(I16 initial) {
            value = initial;
        }

        I16 Inc() {
            value++;
            ret value;
        }
    }

    I16 main() {
        Counter c = Init<Counter>(41);
        ret c.Inc();
    }
}
```

## 13. Type Declarations

### Syntax

```text
type-declaration:
    type identifier type-parent? { skeleton-method* }

type-parent:
    : qualified-name

skeleton-method:
    skeleton type-name identifier ( parameter-list? ) ;
```

### Semantics

A `type` declares an interface-like method set and vtable slots. A class that
extends a `type` shall implement every skeleton method with the exact
signature.

A `type` may extend another `type` (`type B : A`) and inherits its skeleton
methods: a class that extends `B` shall implement those of `A` and of `B`. A
`type` parent shall be a `type`, and a cycle of `type` parents is an error.
A `type` cannot be generic.

A `type` has no size and no fields: it is used only behind a pointer, as
`Ptr<Shape>` or `Ref<Shape>`. `Shape s;`, or a field, parameter or return of
type `Shape`, is `a type has no size; use Ref<Shape> or Ptr<Shape>`. Through
such a pointer you can call the skeleton methods, those inherited from the
types it extends, and the methods of `Storeable`; `Free` of a `Ptr<Shape>`
destroys the object's own class. `Ptr<Square>` and `Ref<Square>` convert
implicitly to `Ptr<Shape>` and `Ref<Shape>` when `Square`, or one of its
ancestors, extends `Shape`.

Every class that implements a `type`, directly or through an ancestor class,
puts each skeleton method in the same vtable slot, so a call through the
`type` pointer reaches the implementation of the object's class.

### Example

```vl
module app {
    type Shape {
        skeleton I16 Area();
    }

    class Square : Shape {
        I16 side;
        OnAlloc(I16 s) { side = s; }
        I16 Area() { ret side * side; }
    }

    I16 TwiceArea(Ref<Shape> s) {
        ret s.Area() * 2;
    }

    I16 main() {
        Square sq = Init<Square>(3);
        ret TwiceArea(sq.Reference());
    }
}
```

## 14. Tags

### Syntax

```text
tags:
    [[ tag-list ]]

tag-list:
    identifier (, identifier)*
```

A tag list may precede a field, a global, a function, a method, a class, a
`type`, an alias, a module, `OnAlloc`, `OnFree`, a skeleton method, a prelude
declaration, and a binding of an `ASM(...)` block.

### Constraints

Each position accepts only these tags:

| Position | Accepted tags |
|---|---|
| field | `get`, `set`, `static`, `visible` |
| method | `static`, `visible` |
| function in `stdlib::core::prelude` | `intrinsic`, `visible` |
| global, function, class, `type`, alias, nested module, `primitive` | `visible` |
| `ASM(...)` binding | `in`, `out` |
| `OnAlloc`, `OnFree`, skeleton method, top-level module | none |

So `[[static]]` on a module global, a `type`, `OnAlloc` or a skeleton is an
error of this table, for example `tag 'static' is not allowed on global 'value'`.

Any other tag is an error, with a suggestion when it looks like a misspelling
(`[[gett]]`: "did you mean 'get'?"). A tag repeated in one list is an error
that names it.

### Semantics

`visible` makes the declaration accessible from every module (see Visibility
in §3). `static` makes a class field or method a static member (§12).
`intrinsic` marks a prelude function that the compiler implements (§3).

For a field named `value`, `[[get]]` generates `GetValue()`, and `[[set]]`
generates `SetValue(T value)`. A collision with an explicitly declared method
is an error. On a field with `get` or `set`, `visible` applies to the
generated accessors and not to the field:

| Field tags | Accessors | Field |
|---|---|---|
| `[[get]]` | `GetX()` private | private |
| `[[visible, get]]` | `GetX()` public | private |
| `[[visible, set]]` | `SetX(T)` public | private |
| `[[visible, get, set]]` | both public | private |
| `[[visible]]` | none | public, read and write |

## 15. Multi-Dispatch

### Syntax

```text
{ target-list } . identifier ( argument-list? )
```

### Constraints

Every target shall be an object: a value, a `Ptr` or a `Ref` to a class, or
a `Ptr` or a `Ref` to a `type`. The targets shall have a common ancestor other than `Storeable`, a class or a
`type`, possibly one of the targets themselves, in which the method is
available, declared or inherited. The nearest such ancestor is used. So
`{base, derived}.M()` and `{circle, square}.Draw()`, where `Circle` and
`Square` both extend the `type` `Drawable`, are valid; two unrelated classes
are not, even when both declare a method with that name, and neither are two
siblings whose common ancestor lacks the method.

The method, as declared in the common ancestor, shall return `U0`. The
arguments are checked once against its parameter list.

Each target receives its own copy of a by-value object argument, and the
method it runs owns that copy. So an argument for a by-value parameter whose
class is not copyable is an error, whatever the number of targets:
`{a, b}.Take(Init<Res>(1))` is
`cannot pass a Res object to several targets: Res is not copyable`, with the
hint `pass a Ref<Res> or a Ptr<Res>, or call each target separately`. In a
generic body whose parameter class depends on a type argument it is an
error of the instance, like the other copy errors (section 12).

### Semantics

Arguments are evaluated once, before the targets. Then, for each target from
left to right, the method is called through the vtable slot it has in the
common ancestor, so each target runs the method of its own class. The
expression type is `U0`.

```vl
module app {
    type Drawable {
        skeleton U0 Draw();
    }

    class Circle : Drawable {
        U0 Draw() { Print(1); }
    }

    class Square : Drawable {
        U0 Draw() { Print(2); }
    }

    I16 main() {
        Circle c = Init<Circle>();
        Ptr<Square> s = Init<Ptr<Square>>();
        {c, s}.Draw();
        Free(s);
        ret 0;
    }
}
```

## 16. Inline Assembly

### Syntax

```text
ASM ( asm-binding-list? ) { assembly-lines }

asm-binding:
    [[ in ]] register = identifier ;
    [[ out ]] register = identifier ;
```

### Constraints

Binding registers shall be `R0` through `R9`. Binding variables shall name
visible variables or parameters. A binding holds a value of up to 16 bits: a
primitive, a `Ptr` or a `Ref`. Binding an object is
`cannot bind a P object to register R0`; bind one of its fields, or a `Ptr`
to it. Bindings appear only in the parenthesized list: tag syntax such as
`[[in]]` inside the raw body is an error.

A function whose block contains a `BL` is not a leaf: it saves the link
register, and the values it keeps across the block live in callee-saved
registers. A block without labels, jumps other than a `BL` to a named
routine, or writes to `PC` runs straight through and may be inlined into its callers; a block with a label is never
copied.

The raw body follows DE1 syntax. Its comments use `//` and `/* ... */`, never
`#`. The optional `#` prefix is accepted for shift amounts in shift
pseudo-instructions and barrel-shifted operands, including `#5`, `#V5`, and
`#VB101`. The amount keeps the CPU grammar's optional sign and digit
separators, so spellings such as `#V+5` and `#VB0_101` also survive inline-ASM
compilation; the CPU still enforces the valid shift range. It is not a general
immediate prefix: `MOV R0, #5` is invalid.

### Semantics

Input bindings copy Vela values into CPU registers before the raw assembly
body. Output bindings copy CPU registers back into Vela variables after the
body.

An inline label resolves within its defining block first. Other blocks can
reference a uniquely named inline label; an ambiguous nonlocal reference is
an error. Any other name in an operand shall be a runtime symbol (such as
`__malloc` or `__heap_start`) or a function or global that the enclosing
function reaches as a name without prefix and may access; a local variable,
parameter or field shall be bound with `[[in]]`/`[[out]]` instead, and a
class, `type`, alias or module cannot be named. Text inside string and
character literals is not a name. Reusing a local label in separate blocks does not create a target
symbol collision. These label rules apply to every block in the program,
including blocks that are never executed. Existing S-suffixed shift
spellings retain their condition and special-register behavior through
normalization to current CPU syntax.

### Example

```vl
module app {
    I16 absAsm(I16 x) {
        I16 out = 0;
        ASM(
            [[in]] R0 = x;
            [[out]] R0 = out;
        ) {
            ABS R0, R0
        }
        ret out;
    }

    I16 main() { ret absAsm(-42); }
}
```

## 17. Implementation Limits

- Declarations whose names begin with `__` are reserved.
- Imports cannot rename (`as`) or re-export, and paths cannot start with
  `self::`, `super::` or `module::`.
- Heap memory is managed by hand with `Init<Ptr<T>>`, `Malloc` and `Free`;
  objects in variables are destroyed automatically.
- Pointer indexing has no bounds checks.
- Primitive values do not have fields or methods.
- Classes and module functions may be generic; methods with their own type
  parameters, generic `type` declarations and generic aliases are not
  supported. An alias may name an instance.
- Instances are invariant: `Ptr<Array<Derived>>` does not convert to
  `Ptr<Array<Base>>`.
- `Init<T>` on a type parameter is an error: take the object as a parameter,
  or build it where the class is known.
- Generic instantiation nests at most 32 levels.
- A `Ref<T>` is only a local variable with an initializer, a parameter or a
  return type: never a field, a global or a type argument.
- The dangling-pointer check (§10) does not follow an address through
  function calls (except the methods that return `Ptr<Self>` or `Ref<Self>`),
  `Cast`, `Ptr<U0>` or inline assembly. For an object that holds a local
  address it does not follow an object returned by a function, an address
  that a method stores, as in `h.SetP(x.Pointer())`, nor an address passed
  to `Init<Ptr<C>>(...)`.
- `Malloc` memory is not initialized, so an object that is not copyable
  cannot be assigned into it; build such objects with `Init<Ptr<T>>`.
- Indexing with `p[i]`, `i != 0`, a `Ptr<Base>` that points to `Derived`
  objects is undefined.
- Assigning through `p[i]` destroys the object there only when the static
  class of `p[i]` is not copyable: with a copyable `Base` and a `Derived` that
  declares `OnFree`, `p[0] = ...` does not run that `OnFree`, because `Malloc`
  memory filled through `p[i]` holds no object to destroy.
